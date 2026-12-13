import { useEffect, useRef, useState, type FormEvent } from "react";
import { dashboardApi, json } from "../../shared/api/dashboard-client";
import {
  summaryMetrics,
  dashboardSections,
  type AnalyticsPresetConfig,
  type AnalyticsPreset,
  type AnalyticsPreference,
  type AnalyticsPresetBundle,
  defaultAnalyticsConfig,
  analyticsConfigKey,
} from "../../../../../packages/data/src/dashboard-presets";
export const summaryLabels = {
  views: "Views",
  unique_viewers: "Estimated viewers",
  playing_time: "Playing time",
  video_startup_time: "Median startup time",
  rebuffer_percentage: "Average buffering",
};
const sectionLabels = {
  activity: "Playback activity",
  views: "Views",
  errors: "Playback errors",
};
export function AnalyticsPresets({
  environmentId,
  canWrite,
  config,
  onApply,
  onTimeZone,
  preserveFilters,
}: {
  environmentId: string;
  canWrite: boolean;
  config: AnalyticsPresetConfig;
  onApply: (config: AnalyticsPresetConfig) => void;
  onTimeZone: (zone: "local" | "UTC") => void;
  preserveFilters: boolean;
}) {
  const [open, setOpen] = useState(false),
    [rows, setRows] = useState<AnalyticsPreset[]>([]),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [prefBusy, setPrefBusy] = useState(false),
    [selectedId, setSelectedId] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [baseline, setBaseline] = useState<AnalyticsPreset | null>(null),
    [preferenceError, setPreferenceError] = useState("");
  const desiredPreference = useRef<
    Partial<Pick<AnalyticsPreference, "time_zone" | "active_preset_id">>
  >({});
  const [preference, setPreference] = useState<AnalyticsPreference>({
    time_zone: "local",
    active_preset_id: null,
    version: 0,
  });
  const [form, setForm] = useState<"new" | "edit" | null>(null),
    [name, setName] = useState(""),
    [visibility, setVisibility] = useState<"personal" | "team">("personal"),
    [confirm, setConfirm] = useState(false);
  const control = useRef(new AbortController()),
    alive = useRef(true),
    operation = useRef(0),
    loadVersion = useRef(0),
    creationIds = useRef(new Map<string, string>()),
    trigger = useRef<HTMLButtonElement>(null);
  const current = useRef(config),
    apply = useRef(onApply),
    zone = useRef(onTimeZone),
    pref = useRef(preference),
    selection = useRef(selectedId),
    initial = useRef(analyticsConfigKey(config));
  current.current = config;
  apply.current = onApply;
  zone.current = onTimeZone;
  selection.current = selectedId;
  const path = `/environments/${environmentId}/analytics-presets`;
  function setPref(value: AnalyticsPreference) {
    pref.current = value;
    setPreference(value);
    zone.current(value.time_zone);
  }
  const message = (cause: unknown) =>
    (cause as Error).message ||
    "Could not confirm the change. Refresh the saved views and try again.";
  async function load(restore = false) {
    const version = ++loadVersion.current;
    setLoading(true);
    try {
      const result = await dashboardApi<AnalyticsPresetBundle>(path, {
        signal: control.current.signal,
      });
      if (!alive.current || version !== loadVersion.current) return;
      setRows(result.data);
      setPref(result.preference);
      if (restore && analyticsConfigKey(current.current) === initial.current) {
        const active = result.data.find(
          (r) => r.id === result.preference.active_preset_id,
        );
        if (active) {
          setSelectedId(active.id);
          setBaseline(structuredClone(active));
          const restored = structuredClone(active.config);
          if (preserveFilters) {
            restored.range = current.current.range;
            restored.videoId = current.current.videoId;
          }
          apply.current(restored);
        }
      } else if (
        selection.current &&
        !result.data.some((r) => r.id === selection.current)
      ) {
        setSelectedId("");
        setBaseline(null);
        setForm(null);
        setConfirm(false);
        setNotice(
          "This saved view is no longer available. Your current settings are still unsaved.",
        );
      }
      return result;
    } catch (cause) {
      if (alive.current) setError(message(cause));
    } finally {
      if (alive.current && version === loadVersion.current) setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    void load(true);
    return () => {
      alive.current = false;
      operation.current++;
      control.current.abort();
    };
  }, [environmentId]);
  const selected = rows.find((row) => row.id === selectedId),
    dirty =
      selected &&
      analyticsConfigKey(selected.config) !== analyticsConfigKey(config);
  const needsReview = Boolean(
    selected && baseline && selected.version !== baseline.version,
  );
  async function persistPreference(
    next: Partial<Pick<AnalyticsPreference, "time_zone" | "active_preset_id">>,
  ) {
    desiredPreference.current = next;
    setPreferenceError("");
    setPrefBusy(true);
    try {
      const result = await dashboardApi<AnalyticsPreference>(
        `/environments/${environmentId}/analytics-preferences`,
        {
          ...json("PUT", { ...pref.current, ...next }),
          signal: control.current.signal,
        },
      );
      if (alive.current) setPref(result);
    } catch (cause) {
      if (alive.current) {
        setPreferenceError(message(cause));
        await load();
      }
    } finally {
      if (alive.current) setPrefBusy(false);
    }
  }
  function choose(id: string) {
    operation.current++;
    setForm(null);
    setConfirm(false);
    setError("");
    setNotice("");
    setSelectedId(id);
    setBaseline(structuredClone(rows.find((r) => r.id === id) ?? null));
    apply.current(
      structuredClone(
        rows.find((r) => r.id === id)?.config ?? defaultAnalyticsConfig(),
      ),
    );
    void persistPreference({ active_preset_id: id || null });
  }
  function edit(mode: "new" | "edit") {
    operation.current++;
    creationIds.current.clear();
    setError("");
    setNotice("");
    setConfirm(false);
    setForm(mode);
    setName(mode === "edit" ? baseline!.name : "");
    setVisibility(mode === "edit" ? baseline!.visibility : "personal");
  }
  function closeForm() {
    operation.current++;
    setForm(null);
    setBusy(false);
    trigger.current?.focus();
  }
  async function save(event?: FormEvent) {
    event?.preventDefault();
    if (busy || prefBusy || loading) return;
    const mode = event ? form : "edit",
      target = mode === "edit" ? baseline : undefined;
    if (mode === "edit" && (!selected?.editable || !target || needsReview))
      return;
    const values = {
      name: event ? name : target!.name,
      visibility: event ? visibility : target!.visibility,
      config: structuredClone(current.current),
    };
    const token = ++operation.current;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const key = JSON.stringify(values);
      let id = target?.id;
      if (!id) {
        id = creationIds.current.get(key) ?? crypto.randomUUID();
        creationIds.current.set(key, id);
      }
      const saved = await dashboardApi<AnalyticsPreset>(
        path + (target ? "/" + target.id : ""),
        {
          ...json(target ? "PUT" : "POST", {
            ...values,
            ...(target ? { version: target.version } : { id }),
          }),
          signal: control.current.signal,
        },
      );
      if (!alive.current || token !== operation.current) return;
      const result = await load();
      if (!alive.current || token !== operation.current || !result) return;
      const authoritative = result.data.find((row) => row.id === saved.id);
      setForm(null);
      if (!authoritative) {
        setSelectedId("");
        setBaseline(null);
        setNotice(
          "The change was confirmed, but the saved view is no longer available.",
        );
        return;
      }
      setSelectedId(authoritative.id);
      setBaseline(structuredClone(saved));
      setNotice("View saved.");
      await persistPreference({ active_preset_id: authoritative.id });
    } catch (cause) {
      if (alive.current && token === operation.current) {
        setError(message(cause));
        await load();
      }
    } finally {
      if (alive.current && token === operation.current) setBusy(false);
    }
  }
  async function remove() {
    if (!selected || busy) return;
    const target = selected;
    setBusy(true);
    setError("");
    try {
      await dashboardApi(path + "/" + target.id, {
        ...json("DELETE", { version: target.version }),
        signal: control.current.signal,
      });
      if (alive.current) {
        setSelectedId("");
        setBaseline(null);
        setConfirm(false);
        setNotice("View deleted. Your current settings are still available.");
        await load();
      }
    } catch (cause) {
      if (alive.current) {
        setError(message(cause));
        await load();
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  function reconcile(keepDraft: boolean) {
    if (!selected) return;
    setBaseline(structuredClone(selected));
    setError("");
    if (!keepDraft) {
      apply.current(structuredClone(selected.config));
      setForm(null);
    }
    setNotice(
      keepDraft
        ? "Draft retained. Saving changes will replace the visible version."
        : "Saved version loaded.",
    );
  }
  function move(
    metric: AnalyticsPresetConfig["metrics"][number],
    direction: number,
  ) {
    const metrics = [...config.metrics],
      at = metrics.indexOf(metric),
      next = at + direction;
    if (next < 0 || next >= metrics.length) return;
    [metrics[at], metrics[next]] = [metrics[next], metrics[at]];
    onApply({ ...config, metrics });
  }
  return (
    <>
      <div className="analytics-toolbar analytics-preset-toolbar">
        <button
          ref={trigger}
          className="secondary"
          aria-expanded={open}
          aria-controls="analytics-presets"
          onClick={() => setOpen((v) => !v)}
        >
          Saved views
        </button>
        <label>
          Time zone
          <select
            value={preference.time_zone}
            disabled={loading || busy || prefBusy}
            onChange={(e) => {
              setError("");
              void persistPreference({
                time_zone: e.target.value as "local" | "UTC",
              });
            }}
          >
            <option value="local">Local time</option>
            <option value="UTC">UTC</option>
          </select>
        </label>
        <span className="analytics-help">
          Dates in the overview and details. Periods retain their original
          timestamps.
        </span>
      </div>
      {prefBusy && <p role="status">Saving preference…</p>}
      {preferenceError && (
        <p role="alert" className="error">
          {preferenceError}{" "}
          <button
            className="text-button"
            disabled={prefBusy || loading || busy}
            onClick={() => void persistPreference(desiredPreference.current)}
          >
            Retry preference
          </button>
        </p>
      )}
      {open && (
        <section
          id="analytics-presets"
          className="analytics-section analytics-presets"
          aria-labelledby="analytics-presets-title"
        >
          <h2 id="analytics-presets-title">Saved views</h2>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          {notice && <p role="status">{notice}</p>}
          <div className="analytics-toolbar">
            <label>
              Saved view
              <select
                value={selectedId}
                disabled={loading || busy || prefBusy}
                onChange={(e) => choose(e.target.value)}
              >
                <option value="">No saved view</option>
                {rows.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.visibility === "team" ? "Team" : "Personal"}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="text-button"
              disabled={loading || busy || prefBusy}
              onClick={() => {
                setError("");
                void load();
              }}
            >
              Refresh saved views
            </button>
            <button
              className="secondary"
              disabled={loading || busy || prefBusy}
              onClick={() => edit("new")}
            >
              New view
            </button>
          </div>
          {loading && <p role="status">Loading saved views…</p>}
          {!loading && rows.length === 0 && (
            <p>
              You have no saved views. Adjust the period, video, and content,
              then save a view to return to it later.
            </p>
          )}
          {needsReview && (
            <div role="alert">
              <p>
                This view changed since you started. Load the saved version or
                keep your draft before replacing it.
              </p>
              <div className="analytics-toolbar">
                <button
                  className="secondary"
                  disabled={busy || loading || prefBusy}
                  onClick={() => reconcile(false)}
                >
                  Load saved version
                </button>
                <button
                  className="text-button"
                  disabled={busy || loading || prefBusy}
                  onClick={() => reconcile(true)}
                >
                  Keep my draft
                </button>
              </div>
            </div>
          )}
          {selected && (
            <>
              <p>
                {selected.visibility === "team"
                  ? "Shared with this environment's team."
                  : "Personal, visible only to you."}{" "}
                {!selected.editable && "Read-only."}{" "}
                {dirty && <strong>Unsaved changes.</strong>}
              </p>
              {selected.editable && (
                <div className="analytics-toolbar">
                  <button
                    className="secondary"
                    disabled={busy || prefBusy || loading || needsReview}
                    onClick={() => void save()}
                  >
                    Save changes
                  </button>
                  <button
                    className="text-button"
                    disabled={busy || prefBusy || loading}
                    onClick={() => edit("edit")}
                  >
                    Edit name and visibility
                  </button>
                  {!confirm ? (
                    <button
                      className="text-button"
                      disabled={busy || prefBusy || loading}
                      onClick={() => setConfirm(true)}
                    >
                      Delete view
                    </button>
                  ) : (
                    <>
                      <span>Delete this saved view?</span>
                      <button
                        className="danger"
                        disabled={busy}
                        onClick={() => void remove()}
                      >
                        Delete view
                      </button>
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => setConfirm(false)}
                      >
                        Keep view
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          )}
          {form && (
            <form
              className="stack-form analytics-preset-form"
              aria-label="Save analytics view"
              onSubmit={save}
            >
              <label>
                View name
                <input
                  autoFocus
                  required
                  maxLength={80}
                  value={name}
                  disabled={busy}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                Visibility
                <select
                  value={visibility}
                  disabled={busy || (!selected?.mine && form === "edit")}
                  onChange={(e) =>
                    setVisibility(e.target.value as "personal" | "team")
                  }
                >
                  <option value="personal">Only me</option>
                  {canWrite && <option value="team">Team</option>}
                </select>
              </label>
              <p className="analytics-help">
                Saves the current period, video, metrics, sections, and panel
                queries. Sharing lets the team view it and members with write
                access edit it.
              </p>
              <div className="analytics-toolbar">
                <button
                  className="primary"
                  disabled={
                    busy ||
                    prefBusy ||
                    loading ||
                    !name.trim() ||
                    (form === "edit" && needsReview)
                  }
                >
                  {busy ? "Saving…" : "Save view"}
                </button>
                <button
                  type="button"
                  className="text-button"
                  onClick={closeForm}
                >
                  Close form
                </button>
              </div>
            </form>
          )}
          <div className="analytics-preset-options">
            <fieldset>
              <legend>Overview metrics</legend>
              {[
                ...config.metrics,
                ...summaryMetrics.filter((m) => !config.metrics.includes(m)),
              ].map((m) => (
                <div key={m} className="analytics-preset-metric">
                  <label>
                    <input
                      type="checkbox"
                      checked={config.metrics.includes(m)}
                      disabled={
                        config.metrics.length === 1 &&
                        config.metrics.includes(m)
                      }
                      onChange={(e) =>
                        onApply({
                          ...config,
                          metrics: e.target.checked
                            ? [...config.metrics, m]
                            : config.metrics.filter((x) => x !== m),
                        })
                      }
                    />
                    {summaryLabels[m]}
                  </label>
                  {config.metrics.includes(m) && (
                    <>
                      <button
                        className="text-button"
                        aria-label={"Move up " + summaryLabels[m]}
                        disabled={config.metrics.indexOf(m) === 0}
                        onClick={() => move(m, -1)}
                      >
                        Move up
                      </button>
                      <button
                        className="text-button"
                        aria-label={"Move down " + summaryLabels[m]}
                        disabled={
                          config.metrics.indexOf(m) ===
                          config.metrics.length - 1
                        }
                        onClick={() => move(m, 1)}
                      >
                        Move down
                      </button>
                    </>
                  )}
                </div>
              ))}
            </fieldset>
            <fieldset>
              <legend>Overview sections</legend>
              {dashboardSections.map((s) => (
                <label key={s}>
                  <input
                    type="checkbox"
                    checked={config.sections.includes(s)}
                    onChange={(e) =>
                      onApply({
                        ...config,
                        sections: e.target.checked
                          ? [...config.sections, s]
                          : config.sections.filter((x) => x !== s),
                      })
                    }
                  />
                  {sectionLabels[s]}
                </label>
              ))}
              <p className="analytics-help">
                Open tools and their query settings are also saved. Results,
                pagination, and unsaved annotation or alert edits are not saved.
              </p>
            </fieldset>
          </div>
        </section>
      )}
    </>
  );
}
