import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type { Asset } from "../../../../../packages/contracts/library";
import { api } from "../../shared/api/asset-client";
const format = (n: number) =>
  new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 }).format(n);
export function ClipEditor({
  asset,
  apiKey,
  media,
  currentTime,
  onCreated,
}: {
  asset: Asset;
  apiKey: string;
  media: HTMLVideoElement | null;
  currentTime: number;
  onCreated: (asset: Asset) => void;
}) {
  const heading = useId(),
    formId = useId(),
    duration = Number(asset.duration),
    [open, setOpen] = useState(false);
  const [title, setTitle] = useState(() =>
      `Clip of ${asset.title}`.slice(0, 512),
    ),
    [start, setStart] = useState("0"),
    [end, setEnd] = useState(() => String(Math.min(30, duration)));
  const [busy, setBusy] = useState(false),
    [previewing, setPreviewing] = useState(false),
    [error, setError] = useState("");
  const request = useRef<AbortController | null>(null),
    version = useRef(0),
    key = useRef<{ body: string; id: string } | null>(null),
    cancelPreview = useRef<() => void>(() => {});
  const disclosure = useRef<HTMLButtonElement>(null),
    titleField = useRef<HTMLInputElement>(null),
    wasOpen = useRef(false);
  useEffect(() => {
    if (open) titleField.current?.focus();
    else if (wasOpen.current) disclosure.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const stopPreview = useCallback(() => {
    cancelPreview.current();
    cancelPreview.current = () => {};
    setPreviewing(false);
  }, []);
  useEffect(
    () => () => {
      version.current++;
      request.current?.abort();
      cancelPreview.current();
    },
    [asset.id, apiKey],
  );
  useEffect(
    () => () => {
      cancelPreview.current();
    },
    [media],
  );
  const from = Number(start),
    to = Number(end),
    length = to - from,
    tolerance = 4 * Number.EPSILON * Math.max(1, Math.abs(from), Math.abs(to));
  const rangeError =
    start.trim() === "" || end.trim() === ""
      ? "Enter the clip's start and end times."
      : !Number.isFinite(from) ||
          !Number.isFinite(to) ||
          from < 0 ||
          to > duration ||
          length + tolerance < 0.5
        ? `Choose an interval of at least 0.5 s between 0 and ${format(duration)} s.`
        : "";
  const valid = !rangeError && title.trim().length > 0 && title.length <= 512;
  function change(which: "start" | "end", value: string) {
    stopPreview();
    setError("");
    (which === "start" ? setStart : setEnd)(value);
  }
  function close() {
    stopPreview();
    version.current++;
    request.current?.abort();
    setBusy(false);
    setOpen(false);
    setError("");
  }
  async function preview() {
    if (!media || !valid || busy) return;
    stopPreview();
    setError("");
    let frame = 0,
      stopped = false;
    const finish = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(frame);
      media.removeEventListener("timeupdate", check);
      media.removeEventListener("ended", finish);
      media.removeEventListener("error", finish);
      media.pause();
      setPreviewing(false);
    };
    const check = () => {
      if (media.currentTime >= to || media.currentTime < from - 0.05) finish();
    };
    const tick = () => {
      check();
      if (!stopped) frame = requestAnimationFrame(tick);
    };
    cancelPreview.current = finish;
    media.currentTime = from;
    media.addEventListener("timeupdate", check);
    media.addEventListener("ended", finish);
    media.addEventListener("error", finish);
    setPreviewing(true);
    frame = requestAnimationFrame(tick);
    try {
      await media.play();
    } catch {
      if (!stopped) {
        finish();
        setError(
          "Could not start the preview. Try again once the video loads.",
        );
      }
    }
  }
  async function create(event: FormEvent) {
    event.preventDefault();
    if (!valid || busy) return;
    stopPreview();
    setError("");
    setBusy(true);
    const body = JSON.stringify({
      title: title.trim(),
      start_time: from,
      end_time: to,
    });
    if (key.current?.body !== body)
      key.current = { body, id: crypto.randomUUID() };
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const current = ++version.current;
    try {
      const child = await api<Asset>(apiKey, `/v1/assets/${asset.id}/clips`, {
        method: "POST",
        headers: { "Idempotency-Key": key.current.id },
        body,
        signal: controller.signal,
      });
      if (!controller.signal.aborted && current === version.current)
        onCreated(child);
    } catch (cause) {
      if (!controller.signal.aborted && current === version.current)
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not confirm the clip. Try again.",
        );
    } finally {
      if (!controller.signal.aborted && current === version.current)
        setBusy(false);
    }
  }
  return (
    <section className="clip-editor" aria-labelledby={heading}>
      <h3 id={heading}>
        {asset.media_type === "audio" ? "Trim audio" : "Trim video"}
      </h3>
      {!open ? (
        <>
          <p className="field-help">
            {asset.media_type === "audio"
              ? "Save a segment as a separate audio asset, with its subtitles."
              : "Save a segment as a separate video, with its subtitles."}
          </p>
          <button
            ref={disclosure}
            className="text-button"
            type="button"
            aria-expanded={false}
            aria-controls={formId}
            onClick={() => setOpen(true)}
          >
            Create a clip
          </button>
        </>
      ) : (
        <form id={formId} onSubmit={create}>
          <label>
            Clip title
            <input
              ref={titleField}
              value={title}
              maxLength={512}
              required
              disabled={busy}
              onChange={(e) => {
                setTitle(e.target.value);
                setError("");
              }}
            />
          </label>
          <div className="clip-boundaries">
            <label>
              Start in seconds
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={duration}
                step="any"
                value={start}
                onChange={(e) => change("start", e.target.value)}
                disabled={busy}
                required
              />
            </label>
            <label>
              End in seconds
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={duration}
                step="any"
                value={end}
                onChange={(e) => change("end", e.target.value)}
                disabled={busy}
                required
              />
            </label>
          </div>
          <div className="clip-sliders">
            <label>
              Interval start
              <input
                type="range"
                aria-label="Interval start"
                min={0}
                max={duration}
                step={0.001}
                value={Number.isFinite(from) ? from : 0}
                disabled={busy}
                onChange={(e) => change("start", e.target.value)}
              />
            </label>
            <label>
              Interval end
              <input
                type="range"
                aria-label="Interval end"
                min={0}
                max={duration}
                step={0.001}
                value={Number.isFinite(to) ? to : duration}
                disabled={busy}
                onChange={(e) => change("end", e.target.value)}
              />
            </label>
          </div>
          <div className="row-actions">
            <button
              className="text-button"
              type="button"
              disabled={busy || !media}
              onClick={() =>
                change(
                  "start",
                  String(
                    Math.min(duration, Math.max(0, currentTime)).toFixed(3),
                  ),
                )
              }
            >
              Mark start here
            </button>
            <button
              className="text-button"
              type="button"
              disabled={busy || !media}
              onClick={() =>
                change(
                  "end",
                  String(
                    Math.min(duration, Math.max(0, currentTime)).toFixed(3),
                  ),
                )
              }
            >
              Mark end here
            </button>
          </div>
          <p className="clip-duration" aria-live="polite">
            {rangeError
              ? "Interval not confirmed"
              : `Clip duration: ${format(length)} s`}
          </p>
          {rangeError && (
            <p className="error" role="alert">
              {rangeError}
            </p>
          )}
          <button
            className="button secondary"
            type="button"
            disabled={!valid || busy || !media}
            onClick={() => (previewing ? stopPreview() : void preview())}
          >
            {previewing ? "Stop preview" : "Preview clip"}
          </button>
          <p className="field-help">
            {asset.media_type === "audio"
              ? "A private audio asset will be created."
              : "A private video will be created."}{" "}
            The original is preserved. You can share the clip and generate
            downloads from its details.
          </p>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {busy && (
            <p role="status" className="field-help">
              Creating the clip… If you close this, the request may continue
              processing.
            </p>
          )}
          <div className="clip-submit">
            <button
              className="button primary"
              type="submit"
              disabled={!valid || busy}
            >
              {busy ? "Creating…" : "Create private clip"}
            </button>
            <button className="text-button" type="button" onClick={close}>
              Close clip editor
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
