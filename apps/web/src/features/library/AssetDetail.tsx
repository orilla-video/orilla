import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Asset } from "../../../../../packages/contracts/library";
import { api } from "../../shared/api/asset-client";
import { TestAssetNotice } from "./TestMode";
import { ClipEditor } from "./ClipEditor";
import { Downloads } from "./Downloads";
import { Sharing } from "./Sharing";
import { PosterEditor } from "./PosterEditor";
import { MetadataEditor } from "./AssetActions";
import { Tracks } from "./Tracks";
import { AudioTracks } from "./AudioTracks";
import { VideoPlayer, type Playback } from "./VideoPlayer";
import { Icon } from "./Icon";
import { Status, processingMessages } from "./Status";
import { bytes, date, duration, errorMessage } from "./formatters";
import { getSaved, saveUploads } from "./upload-persistence";

export function AssetDetail({
  onCreated,
  asset,
  apiKey,
  onClose,
  onDeleted,
  onUpdated,
  canWrite = true,
  onAnalytics,
}: {
  onCreated: (asset: Asset) => void;
  asset: Asset;
  apiKey: string;
  onClose: () => void;
  onDeleted: () => void;
  onUpdated: (asset: Asset) => void;
  canWrite?: boolean;
  onAnalytics?: (asset: Asset) => void;
}) {
  const [tab, setTab] = useState("general");
  const tabId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const tabButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const tabs = [
    ["general", "General"],
    ["sharing", "Share and embed"],
    ["tracks", "Tracks and subtitles"],
    ["downloads", "Downloads"],
  ];
  useEffect(() => {
    heading.current?.focus();
    window.scrollTo(0, 0);
  }, [asset.id]);
  const [descriptor, setDescriptor] = useState<Playback | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [media, setMedia] = useState<HTMLVideoElement | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const requestVersion = useRef(0);
  const renew = useCallback(async () => {
    const version = ++requestVersion.current;
    setLoading(true);
    setError("");
    try {
      const playback = await api<Playback>(
        apiKey,
        `/v1/assets/${asset.id}/playback`,
        { method: "POST" },
      );
      if (version === requestVersion.current) {
        setDescriptor(playback);
        return true;
      }
      return false;
    } catch (cause) {
      if (version === requestVersion.current) setError(errorMessage(cause));
      return false;
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [apiKey, asset.id]);
  useEffect(() => {
    setDescriptor(null);
    setConfirmDelete(false);
    setError("");
    if (asset.status === "ready") void renew();
    return () => {
      requestVersion.current++;
    };
  }, [asset.id, asset.status, renew]);
  async function remove() {
    setDeleting(true);
    setError("");
    try {
      await api(apiKey, `/v1/assets/${asset.id}`, { method: "DELETE" });
      const remaining = getSaved().filter((item) => item.assetId !== asset.id);
      saveUploads(remaining);
      onDeleted();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setDeleting(false);
    }
  }
  return (
    <section className="detail" aria-labelledby="detail-title">
      <div className="detail-breadcrumb">
        <button
          className="text-button"
          onClick={onClose}
          aria-label="Back to library"
        >
          Library
        </button>
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path d="m9 5 7 7-7 7" />
        </svg>
        <span>
          {asset.media_type === "audio" ? "Audio details" : "Video details"}
        </span>
      </div>
      <div className="detail-heading">
        <h1 id="detail-title" ref={heading} tabIndex={-1}>
          {asset.title}
        </h1>
        <button
          className="icon-button"
          onClick={onClose}
          aria-label="Close details"
        >
          <Icon name="close" size={20} />
        </button>
      </div>
      <div className="detail-summary">
        <div className="detail-player">
          {descriptor ? (
            <VideoPlayer
              descriptor={descriptor}
              analytics={false}
              renew={renew}
              onTimeChange={setCurrentTime}
              onMediaReady={setMedia}
            />
          ) : (
            <div
              className="player-placeholder"
              role={asset.status === "processing" ? "status" : undefined}
            >
              <Icon name="video" size={36} />
              <span>
                {loading
                  ? "Preparing playback…"
                  : asset.status === "processing"
                    ? (processingMessages[
                        asset.processing?.phase ?? "running"
                      ] ?? processingMessages.running)
                    : asset.status === "uploading"
                      ? "Waiting for the upload to finish"
                      : asset.status === "errored"
                        ? "The video could not be processed"
                        : "Playback unavailable"}
              </span>
            </div>
          )}
        </div>
        <div className="detail-facts">
          <dl>
            <div>
              <dt>Status</dt>
              <dd>
                <Status status={asset.status} processing={asset.processing} />
              </dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd>{duration(asset.duration)}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{date(asset.created_at)}</dd>
            </div>
            <div>
              <dt>Content type</dt>
              <dd>{asset.media_type === "audio" ? "Audio only" : "Video"}</dd>
            </div>
            {asset.media_type !== "audio" && asset.variants.length > 0 && (
              <div>
                <dt>Available qualities</dt>
                <dd>{asset.variants.map((v) => `${v.height}p`).join(" · ")}</dd>
              </div>
            )}
            <div className="detail-id">
              <dt>Video ID</dt>
              <dd className="identifier">{asset.id}</dd>
            </div>
          </dl>
          <TestAssetNotice
            enabled={asset.test}
            expiresAt={asset.test_expires_at}
          />
          {onAnalytics && (
            <button className="text-button" onClick={() => onAnalytics(asset)}>
              View analytics for this video <Icon name="arrow" size={14} />
            </button>
          )}
        </div>
      </div>
      {error && (
        <p className="error notice" role="alert">
          {error}
        </p>
      )}
      {asset.error_code && (
        <p className="error notice">
          {asset.error_code === "ENVIRONMENT_DERIVED_LIMIT"
            ? "Derived file budget reached. Remove files or ask an administrator to raise the limit, then retry processing."
            : `Processing failed: ${asset.error_code}. Check the original file and try uploading it again.`}
        </p>
      )}
      <div className="detail-tabs" role="tablist" aria-label="Content options">
        {tabs.map(([key, label], index) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`${tabId}-${key}`}
            aria-controls={`${tabId}-panel-${key}`}
            aria-selected={tab === key}
            tabIndex={tab === key ? 0 : -1}
            ref={(node) => {
              tabButtons.current[index] = node;
            }}
            onClick={() => setTab(key)}
            onKeyDown={(event) => {
              let next: number;
              if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
              else if (event.key === "ArrowLeft")
                next = (index + tabs.length - 1) % tabs.length;
              else if (event.key === "Home") next = 0;
              else if (event.key === "End") next = tabs.length - 1;
              else return;
              event.preventDefault();
              setTab(tabs[next][0]);
              tabButtons.current[next]?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="detail-body">
        <div
          role="tabpanel"
          id={`${tabId}-panel-general`}
          aria-labelledby={`${tabId}-general`}
          hidden={tab !== "general"}
          tabIndex={0}
        >
          <MetadataEditor
            asset={asset}
            apiKey={apiKey}
            canWrite={canWrite}
            onUpdated={onUpdated}
          />
          {canWrite &&
            asset.status === "ready" &&
            Number(asset.duration) >= 0.5 && (
              <ClipEditor
                key={"metadata:" + asset.id + apiKey}
                asset={asset}
                apiKey={apiKey}
                media={media}
                currentTime={currentTime}
                onCreated={onCreated}
              />
            )}
          {descriptor?.posterUrl && asset.media_type !== "audio" && (
            <PosterEditor
              asset={asset}
              descriptor={{ ...descriptor, posterUrl: descriptor.posterUrl }}
              currentTime={currentTime}
              apiKey={apiKey}
              canWrite={canWrite}
              onUpdated={onUpdated}
              renew={renew}
            />
          )}
          <section className="source-details">
            <h2>Original file</h2>
            <dl>
              <div>
                <dt>Name</dt>
                <dd>{asset.filename}</dd>
              </div>
              <div>
                <dt>Size</dt>
                <dd>{bytes(asset.source_size)}</dd>
              </div>
            </dl>
          </section>
          {asset.status === "ready" && (
            <button
              className="secondary"
              onClick={() => void renew()}
              disabled={loading}
            >
              <Icon name="refresh" size={16} />
              {loading ? "Renewing…" : "Renew playback"}
            </button>
          )}
          {canWrite && (
            <div className="delete-area">
              {confirmDelete ? (
                <>
                  <p>
                    Delete this video and its files? This action is permanent.
                  </p>
                  <div className="delete-actions">
                    <button
                      className="danger"
                      onClick={remove}
                      disabled={deleting}
                    >
                      {deleting ? "Deleting…" : "Delete video"}
                    </button>
                    <button
                      className="secondary"
                      onClick={() => setConfirmDelete(false)}
                      disabled={deleting}
                    >
                      Cancel
                    </button>
                  </div>
                </>
              ) : (
                <button
                  className="delete-button"
                  onClick={() => setConfirmDelete(true)}
                  disabled={
                    asset.status === "deleting" || asset.status === "deleted"
                  }
                >
                  <Icon name="trash" size={17} />
                  Delete video
                </button>
              )}
            </div>
          )}
        </div>
        <div
          role="tabpanel"
          id={`${tabId}-panel-sharing`}
          aria-labelledby={`${tabId}-sharing`}
          hidden={tab !== "sharing"}
          tabIndex={0}
        >
          {descriptor ? (
            <Sharing
              asset={asset}
              apiKey={apiKey}
              descriptor={descriptor}
              canWrite={canWrite}
              renew={renew}
            />
          ) : (
            <div className="detail-unavailable">
              <h2>Share and embed</h2>
              <p>
                Links will be available when the content is ready and playback
                has been prepared.
              </p>
            </div>
          )}
        </div>
        <div
          role="tabpanel"
          id={`${tabId}-panel-tracks`}
          aria-labelledby={`${tabId}-tracks`}
          hidden={tab !== "tracks"}
          tabIndex={0}
        >
          {!["deleting", "deleted"].includes(asset.status) && (
            <>
              <AudioTracks
                key={"audio:" + asset.id + apiKey}
                asset={asset}
                apiKey={apiKey}
                canWrite={canWrite}
                onPlaybackChanged={renew}
              />
              <Tracks
                asset={asset}
                apiKey={apiKey}
                canWrite={canWrite}
                onPlaybackChanged={renew}
              />
            </>
          )}
        </div>
        <div
          role="tabpanel"
          id={`${tabId}-panel-downloads`}
          aria-labelledby={`${tabId}-downloads`}
          hidden={tab !== "downloads"}
          tabIndex={0}
        >
          {!["deleting", "deleted"].includes(asset.status) && (
            <Downloads
              key={"downloads:" + asset.id + apiKey}
              asset={asset}
              apiKey={apiKey}
              canWrite={canWrite}
            />
          )}
        </div>
      </div>
    </section>
  );
}
