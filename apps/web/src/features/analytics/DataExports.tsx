import { useEffect, useRef, useState } from "react";
import type {
  DataViewExportsEnvelope,
  DataViewExportDay,
} from "../../../../../packages/sdk/src/data";
import { api } from "../../shared/api/asset-client";

const count = new Intl.NumberFormat("en-US");
const utc = new Intl.DateTimeFormat("en-US", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "UTC",
});
const bytes = (value: number) =>
  value < 1024
    ? `${value} B`
    : value < 1024 ** 2
      ? `${count.format(Math.ceil(value / 1024))} KiB`
      : `${count.format(Math.round((value / 1024 ** 2) * 10) / 10)} MiB`;
function status(day: DataViewExportDay) {
  if (day.status === "errored")
    return day.has_file ? "Refresh failed" : "Generation failed";
  if (day.status === "pending")
    return day.has_file ? "Refresh queued" : "Queued";
  if (day.status === "preparing")
    return day.has_file ? "Refreshing" : "Preparing";
  return day.has_file ? "Available" : "File expired";
}

export function DataExports({ environmentId }: { environmentId: string }) {
  const [catalog, setCatalog] = useState<DataViewExportsEnvelope | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [downloadError, setDownloadError] = useState(""),
    [downloading, setDownloading] = useState<string | null>(null);
  const lifetime = useRef<AbortController | null>(null),
    inflight = useRef(false),
    sequence = useRef(0),
    busy = useRef(false);
  const credential = "session:" + environmentId;
  async function load(signal: AbortSignal) {
    if (inflight.current) return;
    inflight.current = true;
    const request = ++sequence.current;
    setLoading(true);
    setError("");
    try {
      const result = await api<DataViewExportsEnvelope>(
        credential,
        "/v1/data/exports/views",
        { signal },
      );
      if (!signal.aborted && request === sequence.current) setCatalog(result);
    } catch (e) {
      if (!signal.aborted && request === sequence.current)
        setError((e as Error).message);
    } finally {
      inflight.current = false;
      if (!signal.aborted) setLoading(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void load(controller.signal);
    const timer = setInterval(() => void load(controller.signal), 30000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [environmentId]);
  async function download(date: string) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy.current) return;
    busy.current = true;
    setDownloading(date);
    setDownloadError("");
    const request = ++sequence.current;
    try {
      // Only discovery uses session headers. The file request uses its exact-file grant alone.
      const fresh = await api<DataViewExportsEnvelope>(
        credential,
        "/v1/data/exports/views",
        { signal },
      );
      if (signal.aborted) return;
      if (request === sequence.current) {
        setCatalog(fresh);
        setError("");
      }
      const file = fresh.data.find((day) => day.export_date === date)?.files[0];
      if (!file)
        throw Error("The file is no longer available. Refresh exports.");
      const response = await fetch(file.path, {
        signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw Error(body?.message ?? "Could not download the file. Try again.");
      }
      const blob = await response.blob();
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob),
        link = document.createElement("a");
      link.href = url;
      link.download = `orilla-video-views-${date}-${file.revision_id}.csv.gz`;
      link.rel = "noreferrer";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      if (!signal.aborted) setDownloadError((e as Error).message);
    } finally {
      busy.current = false;
      if (!signal.aborted) setDownloading(null);
    }
  }
  const refresh = () => {
    setDownloadError("");
    if (lifetime.current) void load(lifetime.current.signal);
  };
  return (
    <section
      id="analytics-exports"
      className="analytics-exports analytics-section"
      aria-labelledby="analytics-exports-title"
      aria-busy={loading}
    >
      <div className="analytics-section-heading">
        <h2 id="analytics-exports-title">Daily exports</h2>
        <button
          className="secondary"
          disabled={loading || Boolean(downloading)}
          onClick={refresh}
        >
          Refresh exports
        </button>
      </div>
      <p className="analytics-help">
        All videos in the environment. Complete days in UTC; analytics filters
        do not affect these files.
      </p>
      <p className="analytics-help">
        Compressed CSV (gzip). Each file is kept for seven days after
        generation. Download links last up to 15 minutes and are renewed when
        downloading.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          <button className="text-button" onClick={refresh}>
            Retry exports
          </button>
        </p>
      )}
      {downloadError && (
        <p className="error" role="alert">
          {downloadError}
        </p>
      )}
      {loading && !catalog && <p role="status">Loading exports…</p>}
      {catalog && !catalog.meta.days.length && (
        <p>There are no daily files yet.</p>
      )}
      {catalog && catalog.meta.days.length > 0 && (
        <div
          className="analytics-table-wrap"
          tabIndex={0}
          role="group"
          aria-label="Daily files, scroll horizontally to see all columns"
        >
          <table
            className="analytics-table analytics-export-table"
            aria-label="Daily exports by UTC date"
          >
            <thead>
              <tr>
                <th>UTC date</th>
                <th>Views</th>
                <th>File</th>
                <th>Status</th>
                <th>Download</th>
              </tr>
            </thead>
            <tbody>
              {catalog.meta.days.map((day) => {
                const file = catalog.data.find(
                  (row) => row.export_date === day.export_date,
                )?.files[0];
                return (
                  <tr key={day.export_date}>
                    <td>
                      <time dateTime={day.export_date}>{day.export_date}</time>
                      {file && (
                        <>
                          <small>
                            Snapshot: {utc.format(Date.parse(file.snapshot_at))}{" "}
                            UTC
                          </small>
                          <small title={file.revision_id}>
                            Revision {file.revision_id.slice(0, 8)}
                          </small>
                        </>
                      )}
                    </td>
                    <td>{file ? count.format(file.row_count) : "—"}</td>
                    <td>
                      {file ? (
                        <>
                          {bytes(file.compressed_bytes)}
                          <small>
                            Expires: {utc.format(Date.parse(file.expires_at))}{" "}
                            UTC
                          </small>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {status(day)}
                      {day.status === "errored" && (
                        <small>
                          {day.has_file
                            ? "The latest revision is still available."
                            : day.error_code === "EXPORT_TOO_LARGE"
                              ? "This day exceeds the size limit."
                              : "Will retry automatically."}
                        </small>
                      )}
                    </td>
                    <td>
                      {file ? (
                        <button
                          className="secondary"
                          disabled={Boolean(downloading)}
                          onClick={() => void download(day.export_date)}
                        >
                          {downloading === day.export_date
                            ? "Downloading…"
                            : "Download CSV"}
                        </button>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="analytics-help">
        Days are grouped by each view's end time. A correction may generate a
        new file revision.
      </p>
    </section>
  );
}
