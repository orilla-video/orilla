import { useEffect, useRef, useState } from "react";
import type { Asset } from "../../../../../packages/contracts/library";
import type { Playback } from "./VideoPlayer";
import { api } from "../../shared/api/asset-client";
import { playbackTime, usePreviewImage } from "../../shared/api/image-client";
export function PosterEditor({
  asset,
  descriptor,
  currentTime,
  apiKey,
  canWrite,
  onUpdated,
  renew,
}: {
  asset: Asset;
  descriptor: Playback & { posterUrl: string };
  currentTime: number;
  apiKey: string;
  canWrite: boolean;
  onUpdated: (asset: Asset) => void;
  renew: () => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false),
    [candidate, setCandidate] = useState<number | undefined>(),
    [draft, setDraft] = useState(""),
    [saving, setSaving] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [retry, setRetry] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);
  const url = new URL(descriptor.posterUrl);
  if (editing && candidate !== undefined)
    url.searchParams.set("time", String(candidate));
  const preview = usePreviewImage(url.href, retry);
  function choose(time: number) {
    const value = Math.max(
      0,
      Math.min(
        Math.round(time * 1000) / 1000,
        Math.max(0, Number(asset.duration) - 0.001),
      ),
    );
    setCandidate(value);
    setDraft(String(value));
    setEditing(true);
    setError("");
    setMessage("");
  }
  async function save(reset = false) {
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const updated = await api<Asset>(
        apiKey,
        `/v1/assets/${asset.id}${reset ? "/thumbnail-time" : ""}`,
        reset
          ? { method: "DELETE", signal: AbortSignal.timeout(30000) }
          : {
              method: "PATCH",
              body: JSON.stringify({ thumbnail_time: candidate }),
              signal: AbortSignal.timeout(30000),
            },
      );
      onUpdated(updated);
      setEditing(false);
      setCandidate(undefined);
      const renewed = await renew();
      setMessage(
        renewed
          ? reset
            ? "Automatic thumbnail restored."
            : "Thumbnail saved."
          : "Thumbnail saved. Renew playback to see it.",
      );
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save the thumbnail. Try again.",
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="poster-section" aria-labelledby="poster-heading">
      <h3 id="poster-heading">Thumbnail</h3>
      <p className="field-help">
        {editing
          ? "Check the frame before saving it."
          : asset.thumbnail_time === undefined
            ? "Automatic selection from the middle of the video."
            : `Frame selected at ${playbackTime(asset.thumbnail_time)}.`}
      </p>
      <div className="poster-preview">
        {preview.src ? (
          <img
            src={preview.src}
            alt={
              editing ? "Preview of the proposed thumbnail" : "Video thumbnail"
            }
          />
        ) : (
          <p role="status">
            {preview.loading ? "Preparing image…" : "Image unavailable"}
          </p>
        )}
      </div>
      {preview.error && (
        <div className="error" role="status">
          {preview.error}
          <button
            className="text-button track-action"
            onClick={() => setRetry((n) => n + 1)}
          >
            Retry image
          </button>
        </div>
      )}
      {canWrite &&
        (editing ? (
          <form
            className="poster-form"
            onSubmit={(event) => {
              event.preventDefault();
              const value = Number(draft);
              if (
                !Number.isFinite(value) ||
                draft.trim() === "" ||
                value < 0 ||
                value >= Number(asset.duration)
              ) {
                setError("Choose a second within the video's duration.");
                return;
              }
              setCandidate(value);
              setError("");
            }}
          >
            <label>
              Time in video (seconds)
              <input
                ref={input}
                type="number"
                min="0"
                max={Math.max(0, Number(asset.duration) - 0.001)}
                step="any"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                disabled={saving}
              />
            </label>
            <button className="secondary" type="submit" disabled={saving}>
              View frame
            </button>
            <div className="row-actions">
              <button
                className="primary"
                type="button"
                disabled={
                  saving ||
                  preview.loading ||
                  !preview.src ||
                  candidate === undefined ||
                  draft.trim() === "" ||
                  !Number.isFinite(Number(draft)) ||
                  Number(draft) !== candidate
                }
                onClick={() => void save()}
              >
                {saving ? "Saving…" : "Save thumbnail"}
              </button>
              <button
                className="secondary"
                type="button"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setCandidate(undefined);
                  setError("");
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <div className="poster-actions">
            <button
              className="text-button track-action"
              onClick={() => choose(currentTime)}
              disabled={saving}
            >
              Choose current frame
            </button>
            {asset.thumbnail_time !== undefined && (
              <button
                className="text-button track-action"
                onClick={() => void save(true)}
                disabled={saving}
              >
                {saving ? "Restoring…" : "Use automatic selection"}
              </button>
            )}
          </div>
        ))}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="success" role="status">
          {message}
        </p>
      )}
    </section>
  );
}
