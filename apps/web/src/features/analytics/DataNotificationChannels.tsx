import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type {
  DataNotificationChannel,
  DataNotificationChannelsResponse,
} from "../../../../../packages/sdk/src/data-alerts";
import { api } from "../../shared/api/asset-client";
import { json } from "../../shared/api/dashboard-client";
const services = { email: "Email", slack: "Slack", pagerduty: "PagerDuty" },
  kinds = { all: "All", threshold: "Threshold", anomaly: "Anomalies" };
const failure = (e: unknown) =>
  (e as { status?: number }).status === 409
    ? "The channel changed or the request was already used. Refresh the list and review the channel before saving."
    : (e as Error).message || "Could not save the channel.";
export function DataNotificationChannels({
  environmentId,
  canWrite,
  refresh,
  onSaved,
}: {
  environmentId: string;
  canWrite: boolean;
  refresh: number;
  onSaved: () => void;
}) {
  const credential = "session:" + environmentId,
    base = "/v1/data/notification-channels",
    heading = useRef<HTMLHeadingElement | null>(null),
    lifetime = useRef<AbortController | null>(null),
    mutating = useRef(false);
  const [data, setData] = useState<DataNotificationChannelsResponse | null>(
      null,
    ),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const [editor, setEditor] = useState<{
      key: string;
      channel?: DataNotificationChannel;
    } | null>(null),
    [confirm, setConfirm] = useState<DataNotificationChannel | null>(null);
  useEffect(() => {
    const c = new AbortController();
    lifetime.current = c;
    return () => c.abort();
  }, []);
  useEffect(() => {
    const c = new AbortController();
    setLoading(true);
    setError("");
    api<DataNotificationChannelsResponse>(credential, base, {
      signal: c.signal,
    })
      .then((value) => {
        if (!c.signal.aborted) setData(value);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(failure(e));
      })
      .finally(() => {
        if (!c.signal.aborted) setLoading(false);
      });
    return () => c.abort();
  }, [credential, refresh, retry]);
  function saved(message: string) {
    setNotice(message);
    setConfirm(null);
    setEditor(null);
    setRetry((n) => n + 1);
    onSaved();
    queueMicrotask(() => heading.current?.focus());
  }
  async function mutate(channel: DataNotificationChannel, remove = false) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || mutating.current) return;
    mutating.current = true;
    setBusy(true);
    setError("");
    try {
      await api(
        credential,
        base + "/" + channel.id + (remove ? "?version=" + channel.version : ""),
        {
          ...(remove
            ? { method: "DELETE" }
            : json("PUT", {
                version: channel.version,
                name: channel.name,
                kind: channel.kind,
                enabled: !channel.enabled,
              })),
          signal,
        },
      );
      if (!signal.aborted)
        saved(
          remove
            ? "Channel deleted"
            : channel.enabled
              ? "Channel paused"
              : "Channel resumed",
        );
    } catch (e) {
      if (!signal.aborted) {
        setError(failure(e));
        setConfirm(null);
      }
    } finally {
      mutating.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <section
      className="analytics-section"
      aria-labelledby="notification-channels-title"
    >
      <div className="analytics-section-heading">
        <h3 id="notification-channels-title" ref={heading} tabIndex={-1}>
          Notification channels
        </h3>
        <button
          className="secondary"
          disabled={loading || busy}
          onClick={() => setRetry((n) => n + 1)}
        >
          Refresh channels
        </button>
      </div>
      <p className="analytics-help">
        Receive incident openings and closures for this environment.
        Notifications may repeat if a confirmation is lost. Provider acceptance
        does not confirm that someone read them.
      </p>
      <p className="analytics-help">
        Changing the destination affects new incidents. Open incidents keep
        their original destination so they can be closed. Pausing or deleting
        does not recall notifications already sent.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {loading && !data && <p role="status">Loading channels…</p>}
      {data && (
        <>
          {!data.capabilities.encryption_configured && (
            <p className="notice">
              An administrator must configure notification encryption to create
              channels or replace destinations. You can pause or delete existing
              channels.
            </p>
          )}
          {!data.capabilities.smtp_configured && (
            <p className="analytics-help">
              Email unavailable: SMTP is not configured. Slack and PagerDuty do
              not need SMTP.
            </p>
          )}
          {canWrite && !editor && (
            <button
              className="secondary"
              disabled={
                busy ||
                loading ||
                !data.capabilities.encryption_configured ||
                data.data.length >= data.capabilities.max_channels
              }
              onClick={() => {
                setNotice("");
                setEditor({ key: crypto.randomUUID() });
              }}
            >
              Create channel
            </button>
          )}
          {editor && canWrite && (
            <ChannelForm
              key={editor.key}
              credential={credential}
              channel={editor.channel}
              capabilities={data.capabilities}
              onSaved={() => saved("Channel saved")}
              onCancel={() => {
                setEditor(null);
                queueMicrotask(() => heading.current?.focus());
              }}
            />
          )}
          {data.data.length === 0 ? (
            <p>There are no channels configured.</p>
          ) : (
            <div
              className="analytics-table-wrap"
              tabIndex={0}
              aria-label="Scroll notification channels"
            >
              <table className="analytics-table data-alert-table">
                <caption className="sr-only">Environment channels</caption>
                <thead>
                  <tr>
                    <th>Channel</th>
                    <th>Service</th>
                    <th>Incidents</th>
                    <th>Status</th>
                    {canWrite && <th>Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {data.data.map((c) => (
                    <tr key={c.id}>
                      <th scope="row">{c.name}</th>
                      <td>{services[c.type]}</td>
                      <td>{kinds[c.kind]}</td>
                      <td>{c.enabled ? "Active" : "Paused"}</td>
                      {canWrite && (
                        <td>
                          <div className="data-alert-actions">
                            <button
                              className="text-button"
                              disabled={busy || !!editor}
                              onClick={() => {
                                setNotice("");
                                setEditor({
                                  key: crypto.randomUUID(),
                                  channel: c,
                                });
                              }}
                            >
                              Edit channel
                            </button>
                            <button
                              className="text-button"
                              disabled={busy || !!editor}
                              onClick={() => void mutate(c)}
                            >
                              {c.enabled ? "Pause channel" : "Resume channel"}
                            </button>
                            <button
                              className="text-button danger"
                              disabled={busy || !!editor}
                              onClick={() => setConfirm(c)}
                            >
                              Delete channel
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
                Delete “{confirm.name}”? Its pending notifications will be
                canceled; history is retained.
              </p>
              <div className="data-alert-actions">
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => void mutate(confirm, true)}
                >
                  Confirm channel deletion
                </button>
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => setConfirm(null)}
                >
                  Cancel channel deletion
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
function ChannelForm({
  credential,
  channel,
  capabilities,
  onSaved,
  onCancel,
}: {
  credential: string;
  channel?: DataNotificationChannel;
  capabilities: DataNotificationChannelsResponse["capabilities"];
  onSaved: () => void;
  onCancel: () => void;
}) {
  const id = useId(),
    nameInput = useRef<HTMLInputElement | null>(null),
    controller = useRef<AbortController | null>(null),
    sending = useRef(false),
    requestId = useRef(crypto.randomUUID());
  const [name, setName] = useState(channel?.name ?? ""),
    [type, setType] = useState<DataNotificationChannel["type"]>(
      channel?.type ?? (capabilities.smtp_configured ? "email" : "slack"),
    ),
    [kind, setKind] = useState<DataNotificationChannel["kind"]>(
      channel?.kind ?? "all",
    ),
    [enabled, setEnabled] = useState(channel?.enabled ?? true),
    [destination, setDestination] = useState(""),
    [version, setVersion] = useState(channel?.version ?? 0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false),
    [notice, setNotice] = useState("");
  useEffect(() => {
    const c = new AbortController();
    controller.current = c;
    nameInput.current?.focus();
    return () => c.abort();
  }, []);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    setConflict(false);
    try {
      const value = {
        name,
        kind,
        enabled,
        ...(destination ? { destination } : {}),
      };
      await api(
        credential,
        "/v1/data/notification-channels" + (channel ? "/" + channel.id : ""),
        {
          ...json(
            channel ? "PUT" : "POST",
            channel
              ? { ...value, version }
              : { ...value, type, request_id: requestId.current },
          ),
          signal,
        },
      );
      if (!signal.aborted) {
        setDestination("");
        onSaved();
      }
    } catch (e) {
      if (!signal.aborted) {
        setError(failure(e));
        setConflict(
          Boolean(channel && (e as { status?: number }).status === 409),
        );
      }
    } finally {
      sending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  async function current() {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const r = await api<DataNotificationChannelsResponse>(
        credential,
        "/v1/data/notification-channels",
        { signal },
      );
      if (signal.aborted) return;
      const found = r.data.find((c) => c.id === channel?.id);
      if (!found)
        throw new Error(
          "The channel is no longer available. Close the form and refresh the list.",
        );
      setVersion(found.version);
      setConflict(false);
      setError("");
      setNotice(
        "Review your draft: saving will replace the current version's name, types, and status. The destination only changes if you enter a new one.",
      );
    } catch (e) {
      if (!signal.aborted) setError(failure(e));
    } finally {
      sending.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <form
      className="data-alert-form"
      aria-label="Configure channel"
      aria-busy={busy}
      onSubmit={(e) => void submit(e)}
    >
      <h4>{channel ? "Edit channel" : "New channel"}</h4>
      <fieldset className="data-alert-fields" disabled={busy}>
        <label>
          Channel name
          <input
            ref={nameInput}
            value={name}
            maxLength={120}
            required
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Service
          <select
            value={type}
            disabled={!!channel}
            onChange={(e) => {
              setType(e.target.value as typeof type);
              setDestination("");
            }}
          >
            {Object.entries(services).map(([value, label]) => (
              <option
                key={value}
                value={value}
                disabled={value === "email" && !capabilities.smtp_configured}
              >
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Incident types
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as typeof kind)}
          >
            {Object.entries(kinds).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Channel destination
          <input
            type="password"
            autoComplete="new-password"
            value={destination}
            required={!channel}
            maxLength={2048}
            disabled={!capabilities.encryption_configured}
            aria-describedby={id}
            onChange={(e) => setDestination(e.target.value)}
          />
        </label>
        <label className="data-alert-checkbox">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          Channel active
        </label>
      </fieldset>
      <p id={id} className="analytics-help">
        {type === "email"
          ? "One email address."
          : type === "slack"
            ? "Slack incoming webhook URL."
            : "PagerDuty Events v2 integration key."}{" "}
        {channel
          ? "Leave blank to keep the destination."
          : "The destination is stored encrypted and is never shown again."}
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      <div className="data-alert-actions">
        <button className="primary" disabled={busy}>
          {busy ? "Saving…" : "Save channel"}
        </button>
        {conflict && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => void current()}
          >
            Load current version
          </button>
        )}
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={onCancel}
        >
          Close channel form
        </button>
      </div>
    </form>
  );
}
