import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { api } from "../../shared/api/asset-client";
import type { Asset } from "../../../../../packages/contracts/library";
import {
  staticResolutions,
  type StaticRequest,
} from "../../../../../packages/contracts/mux";
type Rendition = {
  id: string;
  resolution: StaticRequest["resolution"];
  name: string;
  status: "preparing" | "ready" | "skipped" | "errored" | "deleting";
  filesize?: string;
  width?: number;
  height?: number;
  error_code?: string | null;
  publicUrl?: string;
};
const labels = {
  preparing: "Preparing",
  ready: "Ready",
  skipped: "Unavailable",
  errored: "Error",
  deleting: "Deleting",
};
const resolutionName = (value: string) =>
  value === "highest"
    ? "MP4 · Highest quality"
    : value === "audio-only"
      ? "M4A · Audio only"
      : `MP4 · ${value}`;
const size = (value?: string) => {
  const bytes = Number(value);
  return bytes > 0
    ? bytes >= 1048576
      ? `${(bytes / 1048576).toFixed(1)} MiB`
      : `${Math.ceil(bytes / 1024)} KiB`
    : "";
};
const errorText = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "Could not complete the operation. Try again.";
const help = (r: Rendition) =>
  r.error_code === "ENVIRONMENT_DERIVED_LIMIT"
    ? "Derived file budget reached. Remove files or ask an administrator to raise the limit, then retry."
    : r.error_code === "NO_AUDIO_TRACK"
      ? "The video has no audio track."
      : r.error_code === "RESOLUTION_UNAVAILABLE"
        ? "This resolution exceeds what the video supports. Choose a lower resolution."
        : r.status === "skipped"
          ? "There is no compatible track for generating this file."
          : "Could not generate the file. You can retry.";
export function Downloads({
  asset,
  apiKey,
  canWrite,
}: {
  asset: Asset;
  apiKey: string;
  canWrite: boolean;
}) {
  const heading = useId(),
    [rows, setRows] = useState<Rendition[] | null>(null),
    [listError, setListError] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [manualLink, setManualLink] = useState("");
  const [resolution, setResolution] =
      useState<StaticRequest["resolution"]>("highest"),
    [busy, setBusy] = useState(""),
    [removeId, setRemoveId] = useState<string | null>(null);
  useEffect(() => {
    if (asset.media_type === "audio") setResolution("audio-only");
  }, [asset.media_type]);
  const mounted = useRef(false),
    epoch = useRef(0),
    refreshId = useRef(0),
    refreshAbort = useRef<AbortController | null>(null),
    operationAbort = useRef<AbortController | null>(null);
  const path = `/v1/assets/${asset.id}/renditions`;
  const refresh = useCallback(
    async (poll = false) => {
      if (poll && refreshAbort.current) return;
      const version = ++refreshId.current;
      refreshAbort.current?.abort();
      const controller = new AbortController();
      refreshAbort.current = controller;
      try {
        const result = await api<{ data: Rendition[] }>(apiKey, path, {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
        });
        if (mounted.current && version === refreshId.current) {
          setRows(result.data);
          setListError("");
        }
      } catch (cause) {
        if (
          mounted.current &&
          version === refreshId.current &&
          !controller.signal.aborted
        )
          setListError(errorText(cause));
      } finally {
        if (refreshAbort.current === controller) refreshAbort.current = null;
      }
    },
    [apiKey, path],
  );
  useEffect(() => {
    mounted.current = true;
    setRows(null);
    setError("");
    setNotice("");
    setManualLink("");
    setBusy("");
    void refresh();
    const timer = setInterval(() => void refresh(true), 4000);
    return () => {
      mounted.current = false;
      epoch.current++;
      refreshId.current++;
      refreshAbort.current?.abort();
      operationAbort.current?.abort();
      clearInterval(timer);
    };
  }, [refresh]);
  async function act(
    action: "create" | "retry" | "delete" | "download" | "copy",
    row?: Rendition,
  ) {
    if (busy) return;
    const current = epoch.current,
      controller = new AbortController();
    operationAbort.current = controller;
    const active = () =>
      mounted.current &&
      epoch.current === current &&
      !controller.signal.aborted;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(15000),
    ]);
    setBusy(action + ":" + (row?.id ?? ""));
    setError("");
    setNotice("");
    setManualLink("");
    try {
      if (action === "download") {
        const data = await api<{ url: string; filename: string }>(
          apiKey,
          `${path}/${row!.id}/download`,
          { signal },
        );
        if (!active()) return;
        const link = document.createElement("a");
        link.href = data.url;
        link.download = data.filename;
        link.referrerPolicy = "no-referrer";
        document.body.append(link);
        link.click();
        link.remove();
        setNotice(
          "Download requested. The private link is valid for 15 minutes.",
        );
      } else if (action === "copy") {
        const currentRows = await api<{ data: Rendition[] }>(apiKey, path, {
          signal,
        });
        if (!active()) return;
        const link = currentRows.data.find((r) => r.id === row!.id)?.publicUrl;
        if (!link)
          throw new Error(
            "The public link is no longer available. Check Share and embed.",
          );
        try {
          await navigator.clipboard.writeText(link);
        } catch {
          if (active()) setManualLink(link);
          throw new Error(
            "Could not copy automatically. Copy the link manually from the field below.",
          );
        }
        if (active())
          setNotice(
            asset.test
              ? "Link copied. Test content is subject to its expiration date."
              : "Public link copied. It works until you revoke access or delete the file.",
          );
      } else {
        await api(
          apiKey,
          action === "create"
            ? path
            : `${path}/${row!.id}${action === "retry" ? "/retry" : ""}`,
          {
            method: action === "delete" ? "DELETE" : "POST",
            signal,
            ...(action === "delete"
              ? {}
              : {
                  body: JSON.stringify(
                    action === "create" ? { resolution } : {},
                  ),
                }),
          },
        );
        if (!active()) return;
        setRemoveId(null);
        setNotice(
          action === "delete"
            ? "Deletion requested."
            : "File preparation started.",
        );
        await refresh();
      }
    } catch (cause) {
      if (active()) setError(errorText(cause));
    } finally {
      if (active()) setBusy("");
    }
  }
  const existing = (rows ?? []).filter((r) => r.status !== "deleting");
  const highest = existing.some((r) => r.resolution === "highest"),
    explicit = existing.some(
      (r) => !["highest", "audio-only"].includes(r.resolution),
    );
  const unavailable = (r: string) =>
    existing.some((item) => item.resolution === r) ||
    (r === "highest" && explicit) ||
    (highest && !["highest", "audio-only"].includes(r));
  function generate(event: FormEvent) {
    event.preventDefault();
    void act("create");
  }
  return (
    <section className="downloads-section" aria-labelledby={heading}>
      <h3 id={heading}>Downloads</h3>
      <p className="field-help">
        {asset.test
          ? "MP4 and M4A files are subject to the test content's expiration date."
          : "MP4 and M4A files are retained until you delete them."}
      </p>
      {listError && (
        <div className="error" role="alert">
          {listError}
          <button
            type="button"
            className="text-button"
            onClick={() => void refresh()}
          >
            Refresh files
          </button>
        </div>
      )}
      {rows === null && !listError && (
        <p role="status" className="field-help">
          Loading files…
        </p>
      )}
      {rows?.length === 0 && (
        <p className="field-help">There are no downloadable files yet.</p>
      )}
      {canWrite && asset.status === "ready" && rows !== null && (
        <form onSubmit={generate} className="download-form">
          <label>
            Download format
            <select
              value={resolution}
              onChange={(e) =>
                setResolution(e.target.value as StaticRequest["resolution"])
              }
              disabled={Boolean(busy)}
            >
              {staticResolutions
                .filter(
                  (value) =>
                    asset.media_type !== "audio" || value === "audio-only",
                )
                .map((value) => (
                  <option
                    key={value}
                    value={value}
                    disabled={unavailable(value)}
                  >
                    {resolutionName(value)}
                  </option>
                ))}
            </select>
          </label>
          <button
            type="submit"
            className="button secondary"
            disabled={Boolean(busy) || unavailable(resolution)}
          >
            {busy === "create:" ? "Requesting…" : "Generate file"}
          </button>
          {highest && (
            <p className="field-help">
              To generate specific resolutions, first delete the highest-quality
              MP4.
            </p>
          )}
        </form>
      )}
      {canWrite && asset.status !== "ready" && (
        <p className="field-help">
          You can generate files when the video is ready.
        </p>
      )}
      {rows && rows.length > 0 && (
        <ul className="download-list">
          {rows.map((row) => (
            <li key={row.id}>
              <div className="download-summary">
                <strong>{resolutionName(row.resolution)}</strong>
                <span className={`download-state ${row.status}`}>
                  {labels[row.status]}
                </span>
              </div>
              <p className="download-meta">
                {row.name}
                {row.filesize ? ` · ${size(row.filesize)}` : ""}
                {row.width && row.height
                  ? ` · ${row.width} × ${row.height}`
                  : ""}
              </p>
              {["errored", "skipped"].includes(row.status) && (
                <p className="field-help">{help(row)}</p>
              )}
              <div className="row-actions">
                {row.status === "ready" && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={Boolean(busy)}
                    onClick={() => void act("download", row)}
                  >
                    Download file
                  </button>
                )}
                {row.status === "ready" && row.publicUrl && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={Boolean(busy)}
                    onClick={() => void act("copy", row)}
                  >
                    Copy public link
                  </button>
                )}
                {canWrite && row.status === "errored" && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={Boolean(busy)}
                    onClick={() => void act("retry", row)}
                  >
                    Retry generation
                  </button>
                )}
                {canWrite && row.status !== "deleting" && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={Boolean(busy)}
                    onClick={() => setRemoveId(row.id)}
                  >
                    Delete file
                  </button>
                )}
              </div>
              {removeId === row.id && (
                <div className="track-confirm">
                  <p>
                    This file will be deleted. If you generate the same format
                    again, its public links may work again.
                  </p>
                  <div className="row-actions">
                    <button
                      type="button"
                      className="button danger"
                      disabled={Boolean(busy)}
                      onClick={() => void act("delete", row)}
                    >
                      Confirm deletion
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={Boolean(busy)}
                      onClick={() => setRemoveId(null)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {rows?.some((r) => r.status === "ready" && !r.publicUrl) && (
        <p className="field-help">
          Private downloads use a 15-minute link. Enable a public link in Share
          and embed to copy a permanent URL.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {manualLink && rows?.some((row) => row.publicUrl === manualLink) && (
        <label className="download-copy">
          Public link to copy
          <input
            readOnly
            value={manualLink}
            onFocus={(event) => event.target.select()}
          />
        </label>
      )}
      {notice && (
        <p className="success" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
