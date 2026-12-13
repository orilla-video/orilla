import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/asset-client";
import type { Asset } from "../../../../../packages/contracts/library";
import type { Playback } from "./VideoPlayer";
type PublicLink = { id: string; policy: "public"; embedUrl: string };
const html = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
export function Sharing({
  asset,
  apiKey,
  descriptor,
  canWrite,
  renew,
}: {
  asset: Asset;
  apiKey: string;
  descriptor: Playback;
  canWrite: boolean;
  renew: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false),
    [links, setLinks] = useState<PublicLink[]>([]),
    [mode, setMode] = useState("temporary");
  const [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const [autoplay, setAutoplay] = useState(false),
    [muted, setMuted] = useState(false),
    [loop, setLoop] = useState(false),
    [start, setStart] = useState(0);
  const [clipEnabled, setClipEnabled] = useState(false);
  const [clipStart, setClipStart] = useState("0");
  const [clipEnd, setClipEnd] = useState(
    String(Math.min(Number(asset.duration), 7200)),
  );
  const [clipBusy, setClipBusy] = useState(false);
  const [applied, setApplied] = useState<{
    assetId: string;
    mode: string;
    start: number;
    end: number;
    descriptor: Playback;
  } | null>(null);
  const clipRequest = useRef<AbortController | null>(null);
  const revision = useRef(0);
  function invalidateClip() {
    ++revision.current;
    clipRequest.current?.abort();
    setApplied(null);
    setClipBusy(false);
    setMessage("");
    setError("");
  }
  useEffect(
    () => () => {
      ++revision.current;
      clipRequest.current?.abort();
    },
    [asset.id, apiKey],
  );
  const from = Number(clipStart),
    to = Number(clipEnd);
  const validInterval =
    clipStart.trim() !== "" &&
    clipEnd.trim() !== "" &&
    Number.isFinite(from) &&
    Number.isFinite(to) &&
    from >= 0 &&
    from < Number(asset.duration) &&
    from <= 7200 &&
    to > from &&
    to <= Math.min(Number(asset.duration), 7200);
  const activeClip =
    applied?.assetId === asset.id && applied.mode === mode ? applied : null;
  const playbackDuration = clipEnabled
    ? activeClip?.descriptor.clip
      ? activeClip.descriptor.clip.end - activeClip.descriptor.clip.start
      : 0
    : Number(asset.duration);
  const maxStart = Math.max(0, playbackDuration - 0.1);
  const activeDescriptor = clipEnabled ? activeClip?.descriptor : descriptor;
  async function applyClip() {
    if (!validInterval) return;
    invalidateClip();
    const version = revision.current,
      abort = new AbortController();
    clipRequest.current = abort;
    setClipBusy(true);
    try {
      const playback = await api<Playback>(
        apiKey,
        `/v1/assets/${asset.id}/playback`,
        {
          method: "POST",
          body: JSON.stringify({ asset_start_time: from, asset_end_time: to }),
          signal: abort.signal,
        },
      );
      if (abort.signal.aborted || version !== revision.current) return;
      if (!playback.clip)
        throw new Error(
          "The server does not yet support instant clips. Update it before sharing this segment.",
        );
      setApplied({
        assetId: asset.id,
        mode,
        start: from,
        end: to,
        descriptor: playback,
      });
      setStart((previous) =>
        Math.min(
          previous,
          Math.max(0, playback.clip!.end - playback.clip!.start - 0.1),
        ),
      );
      setMessage("Clip applied. Copy the link or iframe.");
    } catch (cause) {
      if (!abort.signal.aborted && version === revision.current)
        setError(
          (cause as { status?: number }).status === 400
            ? "Check the segment boundaries and try again."
            : (cause as Error).message,
        );
    } finally {
      if (!abort.signal.aborted && version === revision.current)
        setClipBusy(false);
    }
  }
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    setLoading(true);
    setError("");
    api<{ data: PublicLink[] }>(apiKey, `/v1/assets/${asset.id}/sharing`, {
      signal: abort.signal,
    })
      .then((r) => {
        if (abort.signal.aborted) return;
        setLinks(r.data);
        setMode((previous) =>
          previous === "temporary" || r.data.some((l) => l.id === previous)
            ? previous
            : "temporary",
        );
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [open, apiKey, asset.id]);
  const selected = links.find((l) => l.id === mode);
  const base =
    clipEnabled && !activeClip
      ? undefined
      : mode === "temporary"
        ? activeDescriptor?.embedUrl
        : selected?.embedUrl;
  let url = "";
  if (base) {
    const u = new URL(base);
    u.searchParams.set("muted", String(muted));
    u.searchParams.set("autoplay", String(autoplay));
    u.searchParams.set("loop", String(loop));
    if (start > 0)
      u.searchParams.set("start-time", String(Math.min(start, maxStart)));
    if (clipEnabled && activeClip && mode !== "temporary") {
      u.searchParams.set(
        "asset_start_time",
        String(activeClip.descriptor.clip!.start),
      );
      u.searchParams.set(
        "asset_end_time",
        String(
          Math.min(activeClip.descriptor.clip!.end, Number(asset.duration)),
        ),
      );
    }
    url = u.href;
  }
  const code = url
    ? `<div style="aspect-ratio:16/9">\n  <iframe src="${html(url)}" title="${html(asset.title)}" style="width:100%;height:100%;border:0" allow="autoplay; fullscreen" allowfullscreen></iframe>\n</div>`
    : "";
  async function copy(value: string, label: string) {
    setError("");
    try {
      await navigator.clipboard.writeText(value);
      setMessage(label + " copied.");
    } catch {
      setError(
        "Could not copy automatically. Select the text and copy it manually.",
      );
    }
  }
  async function publish() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const link = await api<PublicLink>(
        apiKey,
        `/v1/assets/${asset.id}/sharing`,
        { method: "POST", body: "{}" },
      );
      setLinks((previous) => [
        link,
        ...previous.filter((l) => l.id !== link.id),
      ]);
      invalidateClip();
      setMode(link.id);
      setMessage("Public link created. You can revoke it here.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function revoke() {
    if (!selected) return;
    setBusy(true);
    setError("");
    try {
      await api(apiKey, `/v1/assets/${asset.id}/sharing/${selected.id}`, {
        method: "DELETE",
      });
      setLinks((previous) => previous.filter((l) => l.id !== selected.id));
      invalidateClip();
      setMode("temporary");
      setMessage("Public link revoked. Other links retain their access.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="sharing-section" aria-labelledby="sharing-heading">
      <h3 id="sharing-heading">Share and embed</h3>
      <p className="field-help">
        Playback link and iframe code for your website.
      </p>
      <button
        className="text-button"
        onClick={() => {
          if (open) invalidateClip();
          setOpen(!open);
        }}
        disabled={busy || loading}
        aria-expanded={open}
      >
        {open ? "Close embed options" : "Configure iframe"}
      </button>
      {open && (
        <div className="sharing-fields">
          {loading ? (
            <p role="status">Loading links…</p>
          ) : (
            <label>
              Link access
              <select
                value={mode}
                onChange={(e) => {
                  invalidateClip();
                  setMode(e.target.value);
                  setMessage("");
                }}
                disabled={busy}
              >
                <option value="temporary">Temporary, with expiration</option>
                {links.map((l, i) => (
                  <option key={l.id} value={l.id}>
                    Permanent and public{links.length > 1 ? ` ${i + 1}` : ""},
                    until revoked
                  </option>
                ))}
              </select>
            </label>
          )}
          {mode === "temporary" ? (
            <p className="field-help">
              Anyone with this link can view it until{" "}
              {activeDescriptor?.expiresAt
                ? new Date(activeDescriptor.expiresAt).toLocaleString("en-US")
                : "its expiration date"}
              .
              <button
                className="text-button"
                disabled={busy || clipBusy || (clipEnabled && !validInterval)}
                onClick={async () => {
                  if (clipEnabled) {
                    await applyClip();
                    return;
                  }
                  setBusy(true);
                  try {
                    if (await renew())
                      setMessage(
                        "Temporary link renewed. Copy the new version.",
                      );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Renew temporary link
              </button>
            </p>
          ) : (
            <p className="field-help">
              {asset.test
                ? "The public link does not set a time limit, but this test content will be deleted after expiration."
                : "This link does not expire: use it to keep the video embedded on your page."}{" "}
              Anyone who receives it can view it. Revoking disables this link
              and its iframes.
            </p>
          )}
          {canWrite && (
            <div className="sharing-access">
              {selected ? (
                <button
                  className="delete-button"
                  disabled={busy || loading}
                  onClick={() => void revoke()}
                >
                  {busy ? "Updating access…" : "Revoke public link"}
                </button>
              ) : links.length === 0 ? (
                <>
                  <p className="field-help">
                    {asset.test
                      ? "A public link does not extend test content's lifetime. The"
                      : "To embed without expiration, create a public link. The"}{" "}
                    video will be accessible to anyone who receives it.
                  </p>
                  <button
                    className="secondary"
                    disabled={busy || loading}
                    onClick={() => void publish()}
                  >
                    {busy ? "Creating link…" : "Create public link"}
                  </button>
                </>
              ) : (
                <p className="field-help">
                  This video already has {links.length}{" "}
                  {links.length === 1
                    ? "public link available"
                    : "public links available"}
                  . You can select one above.
                </p>
              )}
            </div>
          )}
          <fieldset className="sharing-options">
            <legend>Link content</legend>
            <label>
              <input
                type="checkbox"
                checked={clipEnabled}
                onChange={(e) => {
                  invalidateClip();
                  setClipEnabled(e.target.checked);
                  setStart(0);
                }}
              />{" "}
              Share a segment
            </label>
          </fieldset>
          {clipEnabled && (
            <>
              <p className="field-help">
                Choose times from the original video. The clip aligns to
                segments and may start earlier or end later. It does not create
                another video.
              </p>
              <label>
                Segment start (seconds)
                <input
                  type="number"
                  min="0"
                  max={Math.min(Number(asset.duration), 7200)}
                  step="any"
                  value={clipStart}
                  onChange={(e) => {
                    invalidateClip();
                    setClipStart(e.target.value);
                  }}
                />
              </label>
              <label>
                Segment end (seconds)
                <input
                  type="number"
                  min="0"
                  max={Math.min(Number(asset.duration), 7200)}
                  step="any"
                  value={clipEnd}
                  onChange={(e) => {
                    invalidateClip();
                    setClipEnd(e.target.value);
                  }}
                />
              </label>
              {!validInterval && (
                <p className="field-help">
                  Enter a start from 0 and a later end within the video's
                  duration, up to 7200 seconds.
                </p>
              )}
              <button
                className="secondary"
                disabled={!validInterval || clipBusy || busy || loading}
                onClick={() => void applyClip()}
              >
                {clipBusy ? "Applying clip…" : "Apply clip"}
              </button>
              {activeClip?.descriptor.clip && (
                <p className="field-help">
                  Actual segment:{" "}
                  {activeClip.descriptor.clip.start.toLocaleString("en-US")}–
                  {activeClip.descriptor.clip.end.toLocaleString("en-US")} s of
                  the original (
                  {(
                    activeClip.descriptor.clip.end -
                    activeClip.descriptor.clip.start
                  ).toLocaleString("en-US")}{" "}
                  s of playback).
                </p>
              )}
              {mode !== "temporary" && (
                <p className="field-help">
                  This link is public: removing the URL boundaries gives access
                  to the full video. Use a temporary link to restrict access to
                  the segment.
                </p>
              )}
            </>
          )}
          <fieldset className="sharing-options">
            <legend>Iframe playback</legend>
            <label>
              <input
                type="checkbox"
                checked={autoplay}
                onChange={(e) => {
                  setAutoplay(e.target.checked);
                  if (e.target.checked) setMuted(true);
                }}
              />{" "}
              Autoplay
            </label>
            <label>
              <input
                type="checkbox"
                checked={muted}
                onChange={(e) => setMuted(e.target.checked)}
              />{" "}
              Start muted
            </label>
            <label>
              <input
                type="checkbox"
                checked={loop}
                onChange={(e) => setLoop(e.target.checked)}
              />{" "}
              Loop video
            </label>
          </fieldset>
          {autoplay && !muted && (
            <p className="field-help">
              The browser may block autoplay with sound.
            </p>
          )}
          <label>
            {clipEnabled ? "Start at segment second" : "Start at second"}
            <input
              type="number"
              min="0"
              max={maxStart}
              step="0.1"
              value={Math.min(start, maxStart)}
              disabled={clipEnabled && !activeClip}
              onChange={(e) =>
                setStart(
                  Math.min(maxStart, Math.max(0, Number(e.target.value) || 0)),
                )
              }
            />
          </label>
          {url && (
            <>
              <label>
                Player link
                <input
                  readOnly
                  value={url}
                  onFocus={(e) => e.target.select()}
                />
              </label>
              <div className="sharing-actions">
                <button
                  className="secondary"
                  onClick={() => void copy(url, "Link")}
                >
                  Copy link
                </button>
                <a
                  className="text-button"
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open player
                </a>
              </div>
              <label>
                Iframe code
                <textarea
                  className="sharing-code"
                  readOnly
                  value={code}
                  rows={6}
                  onFocus={(e) => e.target.select()}
                />
              </label>
              <button
                className="secondary"
                onClick={() => void copy(code, "Iframe code")}
              >
                Copy iframe
              </button>
            </>
          )}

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
        </div>
      )}
    </section>
  );
}
