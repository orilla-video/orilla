import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { NavigationIcon, WorkspaceShell } from "../../app/WorkspaceShell";
export { Brand } from "../../app/WorkspaceShell";
import { api } from "../../shared/api/asset-client";
import type { Asset } from "../../../../../packages/contracts/library";
import { useLibraryFilters } from "./useLibraryFilters";
import { ImportVideo } from "./AssetActions";
import { LegacyApiAccess } from "./LegacyApiAccess";
import { Uploader } from "./Uploader";
import { AssetDetail } from "./AssetDetail";
import { AssetThumbnail } from "./AssetThumbnail";
import { Status } from "./Status";
import { Icon } from "./Icon";
import { bytes, date, duration, errorMessage } from "./formatters";
import type { LibraryPage } from "./types";

export default function LegacyApp() {
  const [connection, setConnection] = useState<{
    apiKey: string;
    initial: LibraryPage;
  } | null>(null);
  if (connection) {
    return <Workspace {...connection} disconnect={() => setConnection(null)} />;
  }
  return (
    <LegacyApiAccess
      onConnected={(apiKey, initial) => setConnection({ apiKey, initial })}
    />
  );
}

export function Workspace({
  apiKey,
  initial,
  disconnect,
  navigation,
  context,
  canWrite = true,
  onActivity,
  notice,
  sessionName,
  onAnalytics,
  selectedAssetId,
  onSelectAsset,
}: {
  apiKey: string;
  initial: LibraryPage;
  disconnect: () => void;
  navigation?: ReactNode;
  context?: ReactNode;
  notice?: string;
  sessionName?: string;
  canWrite?: boolean;
  onActivity?: (active: boolean) => void;
  onAnalytics?: (asset: Asset) => void;
  selectedAssetId?: string | null;
  onSelectAsset?: (id: string | null) => void;
}) {
  const [assets, setAssets] = useState(initial.data);
  const [cursor, setCursor] = useState(initial.nextCursor);
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const selectedId =
    selectedAssetId === undefined ? localSelectedId : selectedAssetId;
  function setSelectedId(id: string | null) {
    if (onSelectAsset) onSelectAsset(id);
    else setLocalSelectedId(id);
  }
  const lastOpened = useRef<HTMLButtonElement | null>(null);
  const { query, filter, setQuery, setFilter } = useLibraryFilters(
    Boolean(onSelectAsset),
  );
  const [uploadOpen, setUploadOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false),
    [importBusy, setImportBusy] = useState(false),
    [message, setMessage] = useState("");
  const [uploadActive, setUploadActive] = useState(false);
  useEffect(() => {
    onActivity?.(uploadActive || importBusy);
  }, [uploadActive, importBusy, onActivity]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const selected = assets.find((asset) => asset.id === selectedId);
  const visible = assets.filter(
    (asset) =>
      (filter === "all" || asset.status === filter) &&
      `${asset.title} ${asset.filename}`
        .toLocaleLowerCase()
        .includes(query.toLocaleLowerCase()),
  );
  const refresh = useCallback(async () => {
    try {
      const requestedId = selectedRef.current;
      const list = await api<LibraryPage>(apiKey, "/v1/assets");
      const extra =
        requestedId && !list.data.some((item) => item.id === requestedId)
          ? await api<Asset>(apiKey, `/v1/assets/${requestedId}`)
          : null;
      const requested =
        extra ?? list.data.find((item) => item.id === requestedId);
      if (requested && ["deleted", "deleting"].includes(requested.status)) {
        setAssets((previous) =>
          previous.filter((item) => item.id !== requested.id),
        );
        if (selectedRef.current === requestedId)
          setError("This video is no longer available.");
        return;
      }
      setAssets((previous) => {
        const latest = new Map(list.data.map((item) => [item.id, item]));
        if (extra) latest.set(extra.id, extra);
        // A complete response also tells us which videos were removed elsewhere.
        // Keep items from subsequent pages only while this page has a cursor.
        const retained = list.nextCursor ? previous : [];
        return [...latest.values()]
          .filter((item) => item.status !== "deleted")
          .concat(
            retained.filter(
              (item) =>
                !latest.has(item.id) &&
                item.status !== "deleted" &&
                item.status !== "deleting",
            ),
          );
      });
      setCursor(list.nextCursor);
      setError("");
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [apiKey]);
  useEffect(() => {
    if (selectedId && !assets.some((asset) => asset.id === selectedId))
      void refresh();
  }, [selectedId, refresh]);
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [refresh]);
  async function reload() {
    setBusy(true);
    await refresh();
    setBusy(false);
  }
  async function loadMore() {
    setBusy(true);
    try {
      const list = await api<LibraryPage>(
        apiKey,
        `/v1/assets?cursor=${encodeURIComponent(cursor!)}`,
      );
      setAssets((previous) => [
        ...previous,
        ...list.data.filter(
          (item) => !previous.some((old) => old.id === item.id),
        ),
      ]);
      setCursor(list.nextCursor);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  function uploaded(assetId: string) {
    void refresh();
    setSelectedId(assetId);
  }
  return (
    <WorkspaceShell
      navigation={
        navigation ?? (
          <span className="nav-item active">
            <NavigationIcon name="library" />
            <span className="nav-label">Library</span>
          </span>
        )
      }
      context={context}
      sessionName={sessionName}
      disconnect={disconnect}
      busy={uploadActive || importBusy}
    >
      <main id="workspace-content" className="main">
        <div className="library-overview" hidden={!!selectedId}>
          <header className="page-heading">
            <div>
              <h1>Video library</h1>
              <p>Your content, from the first file to every playback.</p>
            </div>
            {canWrite && (
              <div className="row-actions library-actions">
                <button
                  className="secondary"
                  disabled={uploadActive || importBusy}
                  onClick={() => {
                    setImportOpen((v) => !v);
                    setMessage("");
                  }}
                  aria-expanded={importOpen}
                >
                  {importOpen ? "Close import" : "Import URL"}
                </button>
                <button
                  className="primary"
                  disabled={importBusy}
                  onClick={() => setUploadOpen((value) => !value)}
                  aria-expanded={uploadOpen}
                >
                  <Icon name={uploadOpen ? "close" : "upload"} size={18} />
                  {uploadOpen ? "Close upload" : "Upload video"}
                </button>
              </div>
            )}
          </header>
          {notice && (
            <p className="error notice" role="alert">
              {notice}
            </p>
          )}
          {canWrite && importOpen && (
            <ImportVideo
              apiKey={apiKey}
              onBusy={setImportBusy}
              onCreated={(asset) => {
                setAssets((previous) => [
                  asset,
                  ...previous.filter((a) => a.id !== asset.id),
                ]);
                setSelectedId(asset.id);
                setImportOpen(false);
                setMessage("Import started. Follow its status in the library.");
              }}
            />
          )}
          {message && (
            <p className="success notice" role="status">
              {message}
            </p>
          )}
          {canWrite && (
            <div
              className={
                uploadOpen || uploadActive
                  ? "upload-section"
                  : "upload-section hidden"
              }
            >
              <Uploader
                key={apiKey}
                visible={uploadOpen}
                apiKey={apiKey}
                onUploaded={uploaded}
                onActive={setUploadActive}
              />
            </div>
          )}
          {error && (
            <div className="error notice" role="alert">
              {error}
              <button className="text-button" onClick={reload}>
                Retry
              </button>
            </div>
          )}
          <div className="library-toolbar">
            <div className="search-field">
              <Icon name="search" size={18} />
              <input
                aria-label="Search videos"
                placeholder="Search by title or filename"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <label className="filter-label">
              <span className="sr-only">Video status</span>
              <select
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              >
                <option value="all">All statuses</option>
                <option value="ready">Ready</option>
                <option value="processing">Processing</option>
                <option value="uploading">Uploading</option>
                <option value="errored">Failed</option>
              </select>
            </label>
            <button
              className="icon-button refresh"
              aria-label="Refresh library"
              onClick={reload}
              disabled={busy}
            >
              <Icon name="refresh" size={18} />
            </button>
          </div>
        </div>
        <div className={`library-layout ${selected ? "has-detail" : ""}`}>
          <section
            className="library"
            aria-label="Video list"
            hidden={!!selectedId}
          >
            <div className="library-caption">
              <span>
                {visible.length} {visible.length === 1 ? "video" : "videos"}
              </span>
              <span>Automatic refresh</span>
            </div>
            {visible.length > 0 ? (
              <div className="asset-table-scroll">
                <table className="asset-table">
                  <caption className="sr-only">
                    Videos in the selected environment
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Title / ID</th>
                      <th scope="col">Duration</th>
                      <th scope="col">Status</th>
                      <th scope="col">Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((asset) => (
                      <tr key={asset.id}>
                        <td>
                          <button
                            className="asset-row"
                            onClick={(event) => {
                              lastOpened.current = event.currentTarget;
                              setSelectedId(asset.id);
                            }}
                          >
                            <AssetThumbnail asset={asset} apiKey={apiKey} />
                            <span className="asset-copy">
                              <strong>{asset.title}</strong>
                              <span className="asset-id">{asset.id}</span>
                              <span className="asset-file">
                                {asset.filename} · {bytes(asset.source_size)}
                                {asset.test === true ? " · Test" : ""}
                              </span>
                            </span>
                          </button>
                        </td>
                        <td className="asset-duration">
                          {duration(asset.duration)}
                        </td>
                        <td>
                          <Status
                            status={asset.status}
                            processing={asset.processing}
                          />
                        </td>
                        <td className="asset-date">{date(asset.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty">
                <span className="empty-symbol">
                  <Icon name="video" size={32} />
                </span>
                <h2>
                  {query || filter !== "all"
                    ? "No results"
                    : "Your first video starts here"}
                </h2>
                <p>
                  {query || filter !== "all"
                    ? "Try another title or change the status filter."
                    : "Upload a file. Once processing finishes, you can play it from this library."}
                </p>
                {canWrite && !query && filter === "all" && (
                  <button
                    className="primary"
                    onClick={() => setUploadOpen(true)}
                  >
                    <Icon name="upload" size={18} />
                    Upload my first video
                  </button>
                )}
              </div>
            )}
            {cursor && (
              <button
                className="secondary load-more"
                onClick={loadMore}
                disabled={busy}
              >
                {busy ? "Loading…" : "Load more videos"}
              </button>
            )}
          </section>
          {selectedId && !selected && (
            <section aria-label="Video details">
              <p role={error ? "alert" : "status"}>
                {error || "Loading video…"}
              </p>
              <button
                className="text-button"
                onClick={() => setSelectedId(null)}
              >
                Back to library
              </button>
            </section>
          )}
          {selected && (
            <AssetDetail
              key={selected.id}
              onCreated={(asset) => {
                setAssets((previous) => [
                  asset,
                  ...previous.filter((item) => item.id !== asset.id),
                ]);
                setSelectedId(asset.id);
                setQuery("");
                setFilter("all");
                setMessage("Clip created. It is being prepared for playback.");
              }}
              onUpdated={(asset) =>
                setAssets((previous) =>
                  previous.map((a) => (a.id === asset.id ? asset : a)),
                )
              }
              canWrite={canWrite}
              asset={selected}
              onAnalytics={onAnalytics}
              apiKey={apiKey}
              onClose={() => {
                setSelectedId(null);
                requestAnimationFrame(() => lastOpened.current?.focus());
              }}
              onDeleted={() => {
                setAssets((previous) =>
                  previous.filter((item) => item.id !== selected.id),
                );
                setSelectedId(null);
                void refresh();
              }}
            />
          )}
        </div>
        <footer className="workspace-footer">
          <span>Orilla Video</span>
          <span>Videos are available when their status is Ready.</span>
        </footer>
      </main>
    </WorkspaceShell>
  );
}
