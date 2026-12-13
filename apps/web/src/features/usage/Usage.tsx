import { useQueryParameters } from "../../shared/hooks/useQueryParameters";
import { useEffect, useRef, useState } from "react";
import type {
  UsageResponse,
  UsageAuxiliaryIngest,
} from "../../../../../packages/sdk/src/usage";
import { api } from "../../shared/api/asset-client";

const number = new Intl.NumberFormat("en-US"),
  date = new Intl.DateTimeFormat("en-US", {
    dateStyle: "short",
    timeStyle: "short",
  });
const count = (value: number, one: string, many: string) =>
  number.format(value) + " " + (value === 1 ? one : many);
function bytes(value: string | null) {
  if (value === null) return "Not measured";
  const amount = BigInt(value),
    units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
  let scale = 1n,
    index = 0;
  while (amount >= scale * 1024n && index < units.length - 1) {
    scale *= 1024n;
    index++;
  }
  const tenths = (amount * 10n) / scale;
  return (
    number.format(tenths / 10n) +
    (tenths % 10n ? "." + String(tenths % 10n) : "") +
    " " +
    units[index]
  );
}

function duration(value: string | null) {
  if (value === null) return "No data";
  const ms = BigInt(value),
    fraction = String(ms % 1000n)
      .padStart(3, "0")
      .replace(/0+$/, "");
  return number.format(ms / 1000n) + (fraction ? "." + fraction : "") + " s";
}
const storageStatus = {
  pending: "Queued",
  scanning: "Measuring",
  complete: "Measured",
  partial: "Partial measurement",
  error: "Measurement failed",
};

function AuxiliaryFacts({ value }: { value: UsageAuxiliaryIngest }) {
  return (
    <small>
      {count(value.audio_sources, "audio track", "audio tracks")} ·{" "}
      {count(value.text_sources, "text track", "text tracks")}
      {value.audio_sources > 0 && (
        <>
          <br />
          Known audio duration: {duration(value.known_audio_duration_ms)}
          {value.unknown_audio_duration_sources > 0 && (
            <>
              <br />
              {count(
                value.unknown_audio_duration_sources,
                "audio track without duration",
                "audio tracks without duration",
              )}
            </>
          )}
        </>
      )}
      {value.tracks_without_history > 0 && (
        <>
          <br />
          {count(
            value.tracks_without_history,
            "track without history",
            "tracks without history",
          )}
        </>
      )}
    </small>
  );
}
const auxiliaryBytes = (value: UsageAuxiliaryIngest | undefined) =>
  !value
    ? "Unavailable"
    : value.accepted_sources
      ? bytes(value.accepted_bytes)
      : "No recorded ingests";

export function Usage({ environmentId }: { environmentId: string }) {
  const [parameters, patch] = useQueryParameters();
  const selectedPeriod = parameters.get("period") ?? "24:hours";
  const range = ["24:hours", "7:days", "30:days", "90:days"].includes(
    selectedPeriod,
  )
    ? selectedPeriod
    : "24:hours";
  const setRange = (value: string) => patch({ period: value });
  const [page, setPage] = useState(1),
    [attempt, setAttempt] = useState(0);
  useEffect(() => setPage(1), [range]);
  const [result, setResult] = useState<{
      scope: string;
      response: UsageResponse;
    } | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState("");
  const scope = JSON.stringify([environmentId, range, page]),
    inflight = useRef(false);
  const response = result?.scope === scope ? result.response : null,
    data = response?.data;
  const [exporting, setExporting] = useState(false),
    [exportError, setExportError] = useState(""),
    [exportNotice, setExportNotice] = useState("");
  const exportRequest = useRef<AbortController | null>(null),
    exportScope = JSON.stringify([environmentId, range]),
    currentExportScope = useRef(exportScope);
  currentExportScope.current = exportScope;
  useEffect(() => {
    setExporting(false);
    setExportError("");
    setExportNotice("");
    return () => exportRequest.current?.abort();
  }, [exportScope]);
  function cancelExport() {
    exportRequest.current?.abort();
    setExporting(false);
    setExportNotice("Export canceled.");
  }
  async function exportCSV() {
    exportRequest.current?.abort();
    const controller = new AbortController();
    exportRequest.current = controller;
    setExporting(true);
    setExportError("");
    setExportNotice("");
    try {
      const query = new URLSearchParams({ "timeframe[]": range, schema: "v3" }),
        blob = await api<Blob>(
          "session:" + environmentId,
          "/v1/usage/export.csv?" + query,
          { signal: controller.signal },
          "csv",
        );
      if (
        controller.signal.aborted ||
        currentExportScope.current !== exportScope
      )
        return;
      const url = URL.createObjectURL(blob),
        link = document.createElement("a");
      link.href = url;
      link.download = "orilla-usage.csv";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportNotice(
        "CSV prepared with all videos for the selected environment and period.",
      );
    } catch (e) {
      if (
        !controller.signal.aborted &&
        currentExportScope.current === exportScope
      )
        setExportError(
          (e as { status?: number }).status === 413
            ? "This report exceeds the export limit. Use the API to select a video."
            : "Could not export usage. Select Export CSV again.",
        );
    } finally {
      if (
        !controller.signal.aborted &&
        currentExportScope.current === exportScope
      )
        setExporting(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    inflight.current = true;
    setLoading(true);
    setError("");
    const query = new URLSearchParams({
      "timeframe[]": range,
      page: String(page),
      limit: "25",
    });
    api<UsageResponse>("session:" + environmentId, "/v1/usage?" + query, {
      signal: controller.signal,
    })
      .then((value) => {
        if (!controller.signal.aborted) setResult({ scope, response: value });
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setError(
            e.status === 413
              ? "There is too much data. Choose a shorter period."
              : "Could not load usage. Try again.",
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          inflight.current = false;
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [environmentId, range, page, scope, attempt]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!inflight.current) setAttempt((value) => value + 1);
    }, 30000);
    return () => clearInterval(timer);
  }, []);
  return (
    <section
      className="analytics-page usage-page"
      aria-labelledby="usage-title"
    >
      <header className="analytics-heading">
        <div>
          <h1 id="usage-title">Environment usage</h1>
          <p>Storage, ingest, and delivery by video.</p>
        </div>
        <div className="analytics-heading-actions">
          <button
            className="secondary"
            disabled={loading}
            onClick={() => setAttempt((value) => value + 1)}
          >
            Refresh usage
          </button>
          <button
            className="secondary"
            disabled={exporting || (loading && !data)}
            onClick={() => void exportCSV()}
          >
            {exporting ? "Preparing CSV…" : "Export CSV"}
          </button>
          {exporting && (
            <button className="text-button" onClick={cancelExport}>
              Cancel export
            </button>
          )}
        </div>
      </header>
      <div className="analytics-toolbar">
        <label>
          Usage period
          <select
            value={range}
            onChange={(event) => {
              setRange(event.target.value);
              setPage(1);
            }}
          >
            <option value="24:hours">Last 24 hours</option>
            <option value="7:days">Last 7 days</option>
            <option value="30:days">Last 30 days</option>
            <option value="90:days">Last 90 days</option>
          </select>
        </label>
      </div>
      <p className="analytics-help">
        The CSV includes all videos in the environment for the selected period,
        regardless of the page shown.
      </p>
      {exporting && <p role="status">Preparing usage CSV…</p>}
      {exportNotice && <p role="status">{exportNotice}</p>}
      {exportError && (
        <p className="error" role="alert">
          {exportError}
        </p>
      )}
      <p className="analytics-help">
        Storage shows the latest available measurement. Ingest and delivery
        cover the selected period.
      </p>
      {loading && !data && <p role="status">Loading usage…</p>}
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          <button
            className="text-button"
            disabled={loading}
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry usage
          </button>
          {data && " The last retrieved data is retained."}
        </p>
      )}
      {data && (
        <>
          <dl className="analytics-statistics">
            <div>
              <dt>Observed storage</dt>
              <dd>{bytes(data.storage.observed_bytes)}</dd>
              <small>
                {count(
                  data.storage.measured_assets,
                  "video measured",
                  "videos measured",
                )}{" "}
                · {number.format(data.storage.unknown_assets)} unmeasured
              </small>
            </div>
            <div>
              <dt>Confirmed delivery</dt>
              <dd>{bytes(data.delivery.confirmed_bytes)}</dd>
              <small>
                {number.format(data.delivery.completed_requests)} completed
                requests
              </small>
            </div>
            <div>
              <dt>Requests without confirmed delivery</dt>
              <dd>
                {number.format(
                  data.delivery.incomplete_requests +
                    data.delivery.pending_requests,
                )}
              </dd>
              <small>
                {count(
                  data.delivery.incomplete_requests,
                  "incomplete",
                  "incomplete",
                )}{" "}
                · {count(data.delivery.pending_requests, "pending", "pending")}
              </small>
            </div>
            {data.ingest && (
              <div>
                <dt>Recorded ingest</dt>
                <dd>
                  {data.ingest.accepted_sources
                    ? bytes(data.ingest.accepted_bytes)
                    : "No recorded ingests"}
                </dd>
                <small>
                  {count(
                    data.ingest.accepted_sources,
                    "primary source",
                    "primary sources",
                  )}{" "}
                  · {number.format(data.ingest.unknown_duration_sources)}{" "}
                  without duration
                  <br />
                  Known duration: {duration(data.ingest.known_duration_ms)}
                </small>
              </div>
            )}
            <div>
              <dt>Added tracks</dt>
              <dd>{auxiliaryBytes(data.auxiliary_ingest)}</dd>
              {data.auxiliary_ingest && (
                <AuxiliaryFacts value={data.auxiliary_ingest} />
              )}
            </div>
          </dl>
          {data.ingest && (
            <>
              <p className="analytics-help">
                Accepted primary sources are recorded once. Internal clips and
                failed transfer attempts are excluded. Added tracks appear
                separately.
              </p>
              {data.ingest.assets_without_history > 0 && (
                <p className="analytics-help">
                  {count(
                    data.ingest.assets_without_history,
                    "video without ingest history",
                    "videos without ingest history",
                  )}
                  . This coverage reflects the inventory, regardless of the
                  period. Earlier usage is not reconstructed.
                </p>
              )}
            </>
          )}
          {data.auxiliary_ingest ? (
            <p className="analytics-help">
              Added tracks record accepted external audio, subtitles, and
              chapters once, even if processing fails. Internal copies are
              excluded. Duration refers to the original audio; text tracks have
              no audio duration. Track history reflects retained inventory,
              regardless of the period.
            </p>
          ) : (
            <p className="analytics-help">
              The server does not report usage for added tracks. It is not
              estimated as zero.
            </p>
          )}
          {(data.storage.stale_assets > 0 || data.storage.error_assets > 0) && (
            <p className="analytics-help">
              Partial coverage: {number.format(data.storage.stale_assets)} stale
              readings and {number.format(data.storage.error_assets)} failed or
              partial measurements. The last valid reading is retained.
            </p>
          )}
          <p className="analytics-help">
            Completed server responses are counted. Delivery for incomplete or
            pending requests is unknown and is excluded from confirmed bytes.
          </p>
          {response.total_row_count === 0 ? (
            <p>There are no videos in this environment yet.</p>
          ) : data.assets.length === 0 ? (
            <p>
              This page no longer contains videos. Go back to the previous page.
            </p>
          ) : (
            <div
              className="analytics-table-wrap"
              tabIndex={0}
              aria-label="Scroll video usage"
            >
              <table className="analytics-table">
                <caption className="sr-only">Usage by video</caption>
                <thead>
                  <tr>
                    <th>Video</th>
                    <th>Storage</th>
                    <th>Last measurement</th>
                    <th>Delivery</th>
                    {data.ingest && <th>Recorded ingest</th>}
                    <th>Added tracks</th>
                    <th>Requests</th>
                  </tr>
                </thead>
                <tbody>
                  {data.assets.map((asset) => (
                    <tr key={asset.asset_id}>
                      <td>
                        {asset.title}
                        {asset.status === "deleted" && (
                          <small>Deleted video</small>
                        )}
                      </td>
                      <td>
                        {bytes(asset.storage.observed_bytes)}
                        <small>
                          {storageStatus[asset.storage.status]}
                          {asset.storage.stale ? " · Stale reading" : ""}
                        </small>
                      </td>
                      <td>
                        {asset.storage.finished_at
                          ? date.format(Date.parse(asset.storage.finished_at))
                          : "Not measured"}
                      </td>
                      <td>
                        {bytes(asset.delivery.confirmed_bytes)}
                        {asset.delivery.unknown_duration_requests > 0 && (
                          <small>
                            {number.format(
                              asset.delivery.unknown_duration_requests,
                            )}{" "}
                            without known duration
                          </small>
                        )}
                      </td>
                      {data.ingest && (
                        <td>
                          {!asset.ingest ||
                          asset.ingest.assets_without_history ? (
                            "No history"
                          ) : (
                            <>
                              {bytes(asset.ingest.accepted_bytes)}
                              <small>
                                {count(
                                  asset.ingest.accepted_sources,
                                  "primary source",
                                  "primary sources",
                                )}
                                {asset.ingest.unknown_duration_sources > 0
                                  ? " · " +
                                    number.format(
                                      asset.ingest.unknown_duration_sources,
                                    ) +
                                    " without duration"
                                  : ""}
                              </small>
                              <small>
                                {duration(asset.ingest.known_duration_ms)} known
                              </small>
                            </>
                          )}
                        </td>
                      )}
                      <td>
                        {auxiliaryBytes(asset.auxiliary_ingest)}
                        {asset.auxiliary_ingest && (
                          <AuxiliaryFacts value={asset.auxiliary_ingest} />
                        )}
                      </td>
                      <td>
                        {number.format(asset.delivery.completed_requests)}{" "}
                        complete
                        <small>
                          {number.format(asset.delivery.incomplete_requests)}{" "}
                          incomplete ·{" "}
                          {number.format(asset.delivery.pending_requests)}{" "}
                          pending
                        </small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {(page > 1 || (response?.total_row_count ?? 0) > 25) && (
        <div className="analytics-pagination">
          <button
            className="secondary"
            disabled={loading || page <= 1}
            onClick={() => setPage((value) => value - 1)}
          >
            Previous usage page
          </button>
          <span>Page {page}</span>
          <button
            className="secondary"
            disabled={loading || page * 25 >= (response?.total_row_count ?? 0)}
            onClick={() => setPage((value) => value + 1)}
          >
            Next usage page
          </button>
        </div>
      )}
      <p className="analytics-help">
        Inventory updates in the background. Check each reading's date. These
        figures are neither invoices nor watch time.
      </p>
    </section>
  );
}
