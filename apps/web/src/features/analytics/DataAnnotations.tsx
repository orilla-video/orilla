import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AnalyticsPanelQueries } from "../../../../../packages/data/src/dashboard-panel-queries";
import type {
  Annotation,
  AnnotationList,
  AnnotationQuery,
} from "../../../../../packages/sdk/src/data-annotations";
import { api } from "../../shared/api/asset-client";
import { json } from "../../shared/api/dashboard-client";
import {
  annotationLocalInput,
  annotationLocalSeconds,
} from "./annotation-time";

const clock = new Intl.DateTimeFormat("en-US", {
    dateStyle: "short",
    timeStyle: "medium",
  }),
  zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
function annotationError(error: unknown) {
  const code = (error as { code?: string })?.code;
  if (code === "version_conflict")
    return "This annotation changed. Your draft is retained; reload the current version before editing it.";
  if (code === "request_conflict")
    return "This creation was already confirmed with different data. Refresh the list before creating it again.";
  if (code === "request_deleted")
    return "The annotation from this attempt was already deleted. Close the form to create another.";
  if (code === "annotation_limit")
    return "The environment has reached 10,000 annotations. Delete one before creating another.";
  if (code === "invalid_parameters")
    return "Check the note, sub-property, and date: up to thirteen months in the past or fourteen days in the future.";
  if ((error as { status?: number })?.status === 404)
    return "This annotation is no longer available. Refresh the list.";
  return "Could not confirm the save. Your draft is retained; retrying will recover the previous attempt before applying changes.";
}

export function DataAnnotations({
  environmentId,
  canWrite,
  timeframe,
  query,
  onQueryChange,
}: {
  environmentId: string;
  canWrite: boolean;
  timeframe: AnnotationQuery["timeframe"];
  query: AnalyticsPanelQueries["annotations"];
  onQueryChange: (value: AnalyticsPanelQueries["annotations"]) => void;
}) {
  const credential = "session:" + environmentId,
    identity = JSON.stringify(timeframe ?? []);
  const { mode } = query;
  const [page, setPage] = useState(1),
    [refresh, setRefresh] = useState(0),
    [loading, setLoading] = useState(true),
    [error, setError] = useState("");
  const [data, setData] = useState<AnnotationList | null>(null),
    [editor, setEditor] = useState<{
      key: string;
      annotation?: Annotation;
    } | null>(null),
    [confirm, setConfirm] = useState<Annotation | null>(null),
    [busy, setBusy] = useState(false),
    [actionError, setActionError] = useState("");
  const [recent, setRecent] = useState<Annotation | null>(null);
  const lifetime = useRef<AbortController | null>(null),
    inflight = useRef(false),
    mutating = useRef(false),
    heading = useRef<HTMLHeadingElement | null>(null),
    deleteTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    setPage(1);
    setData(null);
  }, [mode]);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const controller = new AbortController(),
      query = new URLSearchParams({ page: String(page), limit: "25" }),
      signal = controller.signal;
    if (mode === "selected")
      for (const value of JSON.parse(identity) as Array<string | number>)
        query.append("timeframe[]", String(value));
    inflight.current = true;
    setLoading(true);
    setError("");
    api<AnnotationList>(credential, "/v1/data/annotations?" + query, { signal })
      .then((result) => {
        if (!signal.aborted) setData(result);
      })
      .catch(() => {
        if (!signal.aborted)
          setError("Could not refresh annotations. Try again.");
      })
      .finally(() => {
        if (!signal.aborted) {
          inflight.current = false;
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [environmentId, identity, page, mode, refresh]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!inflight.current && !mutating.current)
        setRefresh((value) => value + 1);
    }, 30000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    setPage(1);
    setData(null);
  }, [identity]);
  function close() {
    setEditor(null);
    setRefresh((value) => value + 1);
    queueMicrotask(() => heading.current?.focus());
  }
  function saved(annotation: Annotation) {
    setRecent(annotation);
    setPage(1);
    close();
  }
  function showAll() {
    onQueryChange({ mode: "all" });
    setPage(1);
    setData(null);
  }
  function cancelDeletion() {
    setConfirm(null);
    queueMicrotask(() => {
      if (deleteTrigger.current?.isConnected) deleteTrigger.current.focus();
      else heading.current?.focus();
    });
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
        "/v1/data/annotations/" +
          confirm.id +
          "?version=" +
          confirm.orilla.version,
        { method: "DELETE", signal },
      );
      if (!signal.aborted) {
        setConfirm(null);
        setRecent(null);
        setRefresh((value) => value + 1);
        queueMicrotask(() => heading.current?.focus());
      }
    } catch (e) {
      if (!signal.aborted) {
        setActionError(annotationError(e));
        setConfirm(null);
        setRefresh((value) => value + 1);
        queueMicrotask(() => heading.current?.focus());
      }
    } finally {
      mutating.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  const outside =
    mode === "selected" &&
    !loading &&
    recent &&
    data?.timeframe?.length === 2 &&
    (Date.parse(recent.date) / 1000 < data.timeframe[0] ||
      Date.parse(recent.date) / 1000 >= data.timeframe[1]);
  return (
    <section
      id="analytics-annotations"
      className="analytics-section data-annotations"
      aria-labelledby="data-annotations-title"
    >
      <div className="analytics-section-heading">
        <h2 id="data-annotations-title" ref={heading} tabIndex={-1}>
          Environment annotations
        </h2>
        <div className="annotation-actions">
          {canWrite && !editor && (
            <button
              className="secondary"
              onClick={() => {
                setActionError("");
                setEditor({ key: crypto.randomUUID() });
              }}
            >
              Create annotation
            </button>
          )}
          <button
            className="secondary"
            disabled={loading || busy}
            onClick={() => setRefresh((value) => value + 1)}
          >
            Refresh annotations
          </button>
        </div>
      </div>
      <p className="analytics-help">
        Record deployments and changes to view alongside playback quality. Notes
        belong to the environment; the video filter does not affect them.
      </p>
      <div className="annotation-toolbar">
        <label>
          Show annotations
          <select
            value={mode}
            onChange={(event) => {
              onQueryChange({ mode: event.target.value as typeof mode });
              setPage(1);
              setData(null);
            }}
          >
            <option value="selected">Selected period</option>
            <option value="all">All, including future</option>
          </select>
        </label>
        <p className="analytics-help">Dates in {zone}. Saved in UTC.</p>
      </div>
      {recent && (
        <p role="status" className="analytics-help">
          Annotation saved.
          {outside && (
            <>
              {" "}
              It is outside the selected period.{" "}
              <button className="text-button" onClick={showAll}>
                View all annotations
              </button>
            </>
          )}
        </p>
      )}
      {editor && canWrite && (
        <AnnotationForm
          key={editor.key}
          environmentId={environmentId}
          annotation={editor.annotation}
          onCancel={close}
          onSaved={saved}
          onReload={(annotation) =>
            setEditor({ key: crypto.randomUUID(), annotation })
          }
        />
      )}
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          <button
            className="text-button"
            disabled={loading}
            onClick={() => setRefresh((value) => value + 1)}
          >
            Retry annotations
          </button>
        </p>
      )}
      {loading && !data && <p role="status">Loading annotations…</p>}
      {!loading && data?.data.length === 0 && (
        <p>
          {page > 1
            ? "This page no longer contains annotations. Go back to the previous page."
            : "There are no annotations in this selection yet."}
        </p>
      )}
      {data && data.data.length > 0 && (
        <div className="analytics-table-wrap">
          <table className="analytics-table annotation-table">
            <caption className="sr-only">Environment annotations</caption>
            <thead>
              <tr>
                <th>Date and time</th>
                <th>Note</th>
                {canWrite && <th>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {data.data.map((annotation) => (
                <tr key={annotation.id}>
                  <td>
                    <time dateTime={annotation.date}>
                      {clock.format(Date.parse(annotation.date))}
                    </time>
                  </td>
                  <td>
                    <p className="annotation-note">{annotation.note}</p>
                    {annotation.sub_property_id && (
                      <small>Sub-property: {annotation.sub_property_id}</small>
                    )}
                  </td>
                  {canWrite && (
                    <td>
                      <div className="annotation-actions">
                        <button
                          className="text-button"
                          disabled={busy || !!editor}
                          onClick={() =>
                            setEditor({ key: crypto.randomUUID(), annotation })
                          }
                        >
                          Edit
                        </button>
                        <button
                          className="text-button danger"
                          disabled={busy || !!editor}
                          onClick={(event) => {
                            deleteTrigger.current = event.currentTarget;
                            setActionError("");
                            setConfirm(annotation);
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
      {(page > 1 || (data?.total_row_count ?? 0) > 25) && (
        <div className="analytics-pagination">
          <button
            className="secondary"
            disabled={page <= 1 || loading}
            onClick={() => {
              setPage((value) => value - 1);
              setData(null);
            }}
          >
            Previous annotations page
          </button>
          <span>Page {page}</span>
          <button
            className="secondary"
            disabled={loading || page * 25 >= (data?.total_row_count ?? 0)}
            onClick={() => {
              setPage((value) => value + 1);
              setData(null);
            }}
          >
            Next annotations page
          </button>
        </div>
      )}
      {confirm && canWrite && (
        <div className="notice">
          <p>Delete this annotation? It will be removed from history.</p>
          <div className="annotation-actions">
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
              onClick={cancelDeletion}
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
    </section>
  );
}

function AnnotationForm({
  environmentId,
  annotation,
  onCancel,
  onSaved,
  onReload,
}: {
  environmentId: string;
  annotation?: Annotation;
  onCancel: () => void;
  onSaved: (value: Annotation) => void;
  onReload: (value: Annotation) => void;
}) {
  const [date, setDate] = useState(() =>
      annotationLocalInput(
        annotation ? Date.parse(annotation.date) : Date.now(),
      ),
    ),
    [note, setNote] = useState(annotation?.note ?? ""),
    [subproperty, setSubproperty] = useState(annotation?.sub_property_id ?? ""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [conflict, setConflict] = useState(false);
  const [recovered, setRecovered] = useState<Annotation | null>(null),
    current = annotation ?? recovered;
  const lifetime = useRef<AbortController | null>(null),
    saving = useRef(false),
    dateField = useRef<HTMLInputElement | null>(null),
    creation = useRef<{ body: string; id: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    dateField.current?.focus();
    return () => controller.abort();
  }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || saving.current) return;
    let seconds: number;
    try {
      seconds = annotationLocalSeconds(date, current?.date);
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    const body = { date: seconds, note, sub_property_id: subproperty };
    const signature = JSON.stringify(body);
    saving.current = true;
    setBusy(true);
    setError("");
    setConflict(false);
    try {
      let target = current;
      if (!target) {
        if (!creation.current)
          creation.current = { body: signature, id: crypto.randomUUID() };
        const original = creation.current;
        try {
          target = (
            await api<{ data: Annotation }>(
              "session:" + environmentId,
              "/v1/data/annotations",
              {
                ...json("POST", {
                  ...JSON.parse(original.body),
                  request_id: original.id,
                }),
                signal,
              },
            )
          ).data;
        } catch (e) {
          const code = (e as { code?: string })?.code;
          if (code === "invalid_parameters" || code === "annotation_limit")
            creation.current = null;
          throw e;
        }
        if (signal.aborted) return;
        if (original.body === signature) {
          onSaved(target);
          return;
        }
        setRecovered(target);
      }
      const response = await api<{ data: Annotation }>(
        "session:" + environmentId,
        "/v1/data/annotations/" + target.id,
        {
          ...json("PATCH", { ...body, version: target.orilla.version }),
          signal,
        },
      );
      if (!signal.aborted) onSaved(response.data);
    } catch (e) {
      if (!signal.aborted) {
        setError(annotationError(e));
        setConflict((e as { code?: string })?.code === "version_conflict");
      }
    } finally {
      saving.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  async function reload() {
    const signal = lifetime.current?.signal;
    if (!current || !signal || signal.aborted || saving.current) return;
    saving.current = true;
    setBusy(true);
    try {
      const response = await api<{ data: Annotation }>(
        "session:" + environmentId,
        "/v1/data/annotations/" + current.id,
        { signal },
      );
      if (!signal.aborted) onReload(response.data);
    } catch (e) {
      if (!signal.aborted) setError(annotationError(e));
    } finally {
      saving.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return (
    <form
      className="annotation-form"
      aria-label="Configure annotation"
      onSubmit={(event) => void save(event)}
    >
      <h3>{current ? "Edit annotation" : "New annotation"}</h3>
      <fieldset className="annotation-fields" disabled={busy}>
        <label>
          Date and time
          <input
            ref={dateField}
            type="datetime-local"
            step="0.001"
            required
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </label>
        <label>
          Sub-property (optional)
          <input
            value={subproperty}
            maxLength={255}
            onChange={(event) => setSubproperty(event.target.value)}
          />
        </label>
        <label className="annotation-wide">
          Note
          <textarea
            required
            maxLength={4000}
            rows={4}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
      </fieldset>
      <p className="analytics-help">
        Use your local time ({zone}). New notes can be dated up to thirteen
        months in the past or fourteen days in the future. Maximum 4,000
        characters; sub-property is an optional label.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
          {conflict && (
            <button
              className="text-button"
              type="button"
              disabled={busy}
              onClick={() => void reload()}
            >
              Reload annotation
            </button>
          )}
        </p>
      )}
      <div className="annotation-actions">
        <button className="primary" disabled={busy || conflict}>
          {busy ? "Saving annotation…" : "Save annotation"}
        </button>
        <button className="secondary" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
