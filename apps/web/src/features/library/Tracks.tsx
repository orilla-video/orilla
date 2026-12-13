import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/asset-client";
import type { Asset } from "../../../../../packages/contracts/library";
import {
  TextTrackForm as TrackForm,
  trackMessage as message,
} from "./TextTrackForm";
import type { PendingTrackUpload } from "../../shared/api/audio-upload";
export type TextTrack = {
  id: string;
  name: string;
  language_code: string;
  text_type: "subtitles" | "chapters";
  closed_captions?: boolean;
  passthrough?: string;
  status: "preparing" | "ready" | "errored";
  error_code?: string | null;
  upload?: PendingTrackUpload;
};
const stateNames = {
  preparing: "Preparing",
  ready: "Ready",
  errored: "Error",
};
const errorHelp = (code?: string | null) =>
  code === "ENVIRONMENT_DERIVED_LIMIT"
    ? "Derived file budget reached. Remove files or ask an administrator to raise the limit, then add the track again."
    : code === "CAPTION_FILE_TOO_LARGE" || code === "SOURCE_TOO_LARGE"
      ? "The file exceeds 5 MiB. Reduce its size and add a new track."
      : code === "INVALID_CAPTION_FILE"
        ? "The file is not a valid UTF-8 SRT or WebVTT file. Correct it and add a new track."
        : "Could not prepare the text. Check the file or its URL and add a new track.";
export function Tracks({
  asset,
  apiKey,
  canWrite,
  onPlaybackChanged,
}: {
  asset: Asset;
  apiKey: string;
  canWrite: boolean;
  onPlaybackChanged: () => Promise<boolean>;
}) {
  const [tracks, setTracks] = useState<TextTrack[] | null>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [mutationError, setMutationError] = useState("");
  const [resumeTrack, setResumeTrack] = useState<TextTrack | null>(null);
  const [editor, setEditor] = useState<TextTrack | "new" | null>(null),
    [removeId, setRemoveId] = useState<string | null>(null),
    [removing, setRemoving] = useState(false);
  const signature = useRef<string | null>(null),
    refreshVersion = useRef(0),
    mounted = useRef(true),
    addButton = useRef<HTMLButtonElement>(null);
  const renewing = useRef(false);
  const playbackChanged = useRef(onPlaybackChanged);
  playbackChanged.current = onPlaybackChanged;
  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    try {
      const result = await api<{ data: TextTrack[] }>(
        apiKey,
        `/v1/assets/${asset.id}/tracks`,
      );
      if (!mounted.current || version !== refreshVersion.current) return;
      setTracks(result.data);
      setError("");
      setEditor((current) =>
        current &&
        current !== "new" &&
        !result.data.some((t) => t.id === current.id)
          ? null
          : current,
      );
      setResumeTrack((current) =>
        current && !result.data.some((t) => t.id === current.id)
          ? null
          : current,
      );
      const next = JSON.stringify(
        result.data
          .filter((t) => t.status === "ready")
          .map((t) => [
            t.id,
            t.name,
            t.language_code,
            t.text_type,
            t.closed_captions,
          ]),
      );
      if (signature.current !== next && asset.status === "ready") {
        if (renewing.current) return;
        renewing.current = true;
        try {
          if (await playbackChanged.current()) signature.current = next;
        } finally {
          renewing.current = false;
        }
      } else if (asset.status !== "ready") signature.current = null;
    } catch (cause) {
      if (mounted.current && version === refreshVersion.current)
        setError(message(cause));
    }
  }, [apiKey, asset.id, asset.status]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => {
      mounted.current = false;
      refreshVersion.current++;
      clearInterval(timer);
    };
  }, [refresh]);
  async function remove(track: TextTrack) {
    setRemoving(true);
    setMutationError("");
    try {
      await api(apiKey, `/v1/assets/${asset.id}/tracks/${track.id}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(30000),
      });
      setRemoveId(null);
      setNotice("Track deleted.");
      await refresh();
      requestAnimationFrame(() => addButton.current?.focus());
    } catch (cause) {
      setMutationError(message(cause));
      await refresh();
    } finally {
      setRemoving(false);
    }
  }
  return (
    <section className="tracks-section" aria-labelledby="tracks-heading">
      <h3 id="tracks-heading">Subtitles and chapters</h3>
      {canWrite && asset.status === "ready" && !editor && !resumeTrack && (
        <button
          ref={addButton}
          className="text-button track-action"
          onClick={() => {
            setEditor("new");
            setRemoveId(null);
            setNotice("");
            setMutationError("");
          }}
        >
          Add track
        </button>
      )}
      {asset.status !== "ready" && (
        <p className="field-help">
          You can add tracks when the video is ready.
        </p>
      )}
      {tracks === null && !error && (
        <p className="field-help" role="status">
          Loading tracks…
        </p>
      )}
      {tracks?.length === 0 && !editor && !resumeTrack && (
        <p className="field-help">
          This video has no subtitles or chapters yet.
        </p>
      )}
      {notice && (
        <p className="success" role="status">
          {notice}
        </p>
      )}
      {mutationError && (
        <p className="error" role="alert">
          {mutationError}
        </p>
      )}
      {error && (
        <div className="error" role="alert">
          <p>{error}</p>
          <button
            className="text-button track-action"
            onClick={() => void refresh()}
          >
            Refresh tracks
          </button>
        </div>
      )}
      {editor === "new" && (
        <TrackForm
          apiKey={apiKey}
          assetId={asset.id}
          onCancel={() => {
            setEditor(null);
            requestAnimationFrame(() => addButton.current?.focus());
          }}
          onAccepted={refresh}
          onSaved={async (cancelled = false) => {
            setEditor(null);
            setNotice(
              cancelled
                ? "Upload canceled."
                : "Track added. Its status updates automatically.",
            );
            await refresh();
            requestAnimationFrame(() => addButton.current?.focus());
          }}
        />
      )}
      <ul className="track-list">
        {tracks?.map((track) => (
          <li key={track.id} className="track-row" aria-label={track.name}>
            {resumeTrack?.id === track.id ? (
              <TrackForm
                key={"resume:" + track.id}
                track={resumeTrack}
                resume
                apiKey={apiKey}
                assetId={asset.id}
                onAccepted={refresh}
                onCancel={() => setResumeTrack(null)}
                onSaved={async (cancelled = false) => {
                  setResumeTrack(null);
                  setNotice(
                    cancelled
                      ? "Upload canceled."
                      : "Upload confirmed. The track will continue preparing.",
                  );
                  await refresh();
                }}
              />
            ) : editor !== "new" && editor?.id === track.id ? (
              <TrackForm
                key={track.id}
                track={editor}
                apiKey={apiKey}
                assetId={asset.id}
                onCancel={() => setEditor(null)}
                onSaved={async () => {
                  setEditor(null);
                  setNotice("Track saved.");
                  await refresh();
                }}
              />
            ) : (
              <>
                <div className="track-summary">
                  <strong>{track.name}</strong>
                  <span
                    className={`status status-${track.status === "ready" ? "ready" : track.status === "errored" ? "errored" : "processing"}`}
                  >
                    {track.upload
                      ? Date.parse(track.upload.expiresAt) <= Date.now()
                        ? "Upload expired"
                        : "Upload pending"
                      : stateNames[track.status]}
                  </span>
                </div>
                <p className="track-kind">
                  {track.language_code} ·{" "}
                  {track.text_type === "chapters"
                    ? "Chapters"
                    : track.closed_captions
                      ? "Subtitles with sounds (CC)"
                      : "Subtitles"}
                </p>
                {track.status === "errored" && (
                  <p className="error">{errorHelp(track.error_code)}</p>
                )}
                {canWrite && !editor && !resumeTrack && (
                  <div className="row-actions">
                    {track.upload ? (
                      <button
                        className="text-button track-action"
                        disabled={
                          Date.parse(track.upload.expiresAt) <= Date.now()
                        }
                        onClick={() => {
                          setResumeTrack(track);
                          setRemoveId(null);
                          setNotice("");
                        }}
                      >
                        Resume upload
                        <span className="sr-only"> {track.name}</span>
                      </button>
                    ) : (
                      <button
                        className="text-button track-action"
                        onClick={() => {
                          setEditor(track);
                          setRemoveId(null);
                          setNotice("");
                        }}
                      >
                        Edit track
                        <span className="sr-only"> {track.name}</span>
                      </button>
                    )}
                    <button
                      className="delete-button track-action"
                      onClick={() => {
                        setRemoveId(track.id);
                        setNotice("");
                      }}
                    >
                      Delete track
                      <span className="sr-only"> {track.name}</span>
                    </button>
                  </div>
                )}
                {removeId === track.id && (
                  <div className="track-confirm">
                    <p>
                      Delete “{track.name}”? It will no longer be available in
                      the video.
                    </p>
                    <div className="row-actions">
                      <button
                        className="danger"
                        disabled={removing}
                        onClick={() => void remove(track)}
                      >
                        {removing ? "Deleting…" : "Delete track"}
                      </button>
                      <button
                        className="secondary"
                        disabled={removing}
                        onClick={() => setRemoveId(null)}
                      >
                        Keep track
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
