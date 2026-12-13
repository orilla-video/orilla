import { useCallback, useEffect, useRef, useState } from "react";
import type { Asset } from "../../../../../packages/contracts/library";
import { api } from "../../shared/api/asset-client";
import { AudioTrackForm } from "./AudioTrackForm";
export type AudioTrack = {
  id: string;
  name: string;
  language_code?: string;
  primary?: boolean;
  status: "preparing" | "ready" | "errored";
  error_code?: string;
  upload?: {
    id: string;
    status: string;
    filename: string;
    fingerprint: string;
    sizeBytes: number;
    expiresAt: string;
  };
};
export const audioMessage = (cause: unknown) =>
  cause instanceof TypeError ||
  (cause instanceof Error && cause.name === "TimeoutError")
    ? "Could not confirm the operation. Check your connection and try again."
    : cause instanceof Error
      ? cause.message
      : "Could not complete the operation. Try again.";
export function AudioTracks({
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
  const [tracks, setTracks] = useState<AudioTrack[] | null>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [editor, setEditor] = useState<{
      track?: AudioTrack;
      resume?: boolean;
    } | null>(null),
    [removeId, setRemoveId] = useState<string | null>(null),
    [removing, setRemoving] = useState(false);
  const mounted = useRef(true),
    version = useRef(0),
    signature = useRef<string | null>(null),
    renewing = useRef(false),
    playback = useRef(onPlaybackChanged),
    add = useRef<HTMLButtonElement>(null);
  playback.current = onPlaybackChanged;
  const refresh = useCallback(async () => {
    const current = ++version.current;
    try {
      const result = await api<{ data: AudioTrack[] }>(
        apiKey,
        `/v1/assets/${asset.id}/audio-tracks`,
      );
      if (!mounted.current || current !== version.current) return;
      setTracks(result.data);
      setError("");
      const next = JSON.stringify(
        result.data
          .filter((t) => t.status === "ready")
          .map((t) => [t.id, t.name, t.language_code, t.primary]),
      );
      if (
        asset.status === "ready" &&
        next !== signature.current &&
        !renewing.current
      ) {
        renewing.current = true;
        try {
          if (await playback.current()) signature.current = next;
        } finally {
          renewing.current = false;
        }
      }
    } catch (cause) {
      if (mounted.current && current === version.current)
        setError(audioMessage(cause));
    }
  }, [asset.id, asset.status, apiKey]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), 4000);
    return () => {
      mounted.current = false;
      version.current++;
      clearInterval(timer);
    };
  }, [refresh]);
  const close = () => {
    setEditor(null);
    requestAnimationFrame(() => add.current?.focus());
  };
  async function saved() {
    if (!mounted.current) return;
    close();
    setNotice("Audio saved.");
    await refresh();
  }
  async function remove(track: AudioTrack) {
    setRemoving(true);
    setError("");
    try {
      await api(apiKey, `/v1/assets/${asset.id}/audio-tracks/${track.id}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(30000),
      });
      if (!mounted.current) return;
      setRemoveId(null);
      setNotice("Audio deleted.");
      await refresh();
      add.current?.focus();
    } catch (cause) {
      if (mounted.current) setError(audioMessage(cause));
    } finally {
      if (mounted.current) setRemoving(false);
    }
  }
  return (
    <section className="tracks-section" aria-labelledby="audio-heading">
      <h3 id="audio-heading">Audio tracks</h3>
      {canWrite && asset.status === "ready" && !editor && (
        <button
          className="text-button track-action"
          ref={add}
          onClick={() => {
            setEditor({});
            setNotice("");
            setRemoveId(null);
          }}
        >
          Add audio
        </button>
      )}
      {asset.status !== "ready" && (
        <p className="field-help">You can add audio when the file is ready.</p>
      )}
      {tracks === null && !error && (
        <p role="status" className="field-help">
          Loading audio…
        </p>
      )}
      {tracks?.length === 0 && (
        <p className="field-help">This file has no audio tracks.</p>
      )}
      {editor && canWrite && (
        <AudioTrackForm
          key={(editor.track?.id ?? "new") + Boolean(editor.resume)}
          apiKey={apiKey}
          assetId={asset.id}
          track={editor.track}
          resume={editor.resume}
          onSaved={saved}
          onAccepted={refresh}
          onClose={close}
        />
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="success" role="status">
          {notice}
        </p>
      )}
      <ul className="track-list">
        {tracks?.map((track) => (
          <li key={track.id} className="track-row" aria-label={track.name}>
            <div className="track-summary">
              <strong>{track.name}</strong>
              <span className={`status ${track.status}`}>
                {track.upload
                  ? "Upload pending"
                  : track.status === "ready"
                    ? "Ready"
                    : track.status === "errored"
                      ? "Error"
                      : "Preparing"}
              </span>
            </div>
            <p className="track-kind">
              {[
                track.language_code,
                track.primary ? "Original audio" : "Additional audio",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {track.status === "errored" && (
              <p className="field-help">
                {track.error_code === "ENVIRONMENT_DERIVED_LIMIT"
                  ? "Derived file budget reached. Remove files or ask an administrator to raise the limit, then add the track again."
                  : "Could not prepare the audio. Check the file or its URL and add a new track."}
              </p>
            )}
            {track.upload && (
              <p className="field-help">
                Select “{track.upload.filename}” again to continue with the
                remaining parts.
              </p>
            )}
            {canWrite && asset.status === "ready" && !editor && (
              <div className="row-actions">
                {track.upload ? (
                  <button
                    className="text-button track-action"
                    onClick={() => setEditor({ track, resume: true })}
                  >
                    Resume upload
                  </button>
                ) : (
                  <button
                    className="text-button track-action"
                    onClick={() => setEditor({ track })}
                  >
                    Edit
                  </button>
                )}
                {!track.primary && (
                  <button
                    className="delete-button track-action"
                    onClick={() => {
                      setRemoveId(track.id);
                      setError("");
                    }}
                  >
                    Delete
                  </button>
                )}
              </div>
            )}
            {canWrite && removeId === track.id && (
              <div className="track-confirm">
                <p>Delete this audio? The main file will remain available.</p>
                <div className="row-actions">
                  <button
                    className="danger"
                    disabled={removing}
                    onClick={() => void remove(track)}
                  >
                    {removing ? "Deleting…" : "Delete audio"}
                  </button>
                  <button
                    className="secondary"
                    disabled={removing}
                    onClick={() => setRemoveId(null)}
                  >
                    Keep audio
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
