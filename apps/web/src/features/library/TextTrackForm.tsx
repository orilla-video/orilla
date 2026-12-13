import { useEffect, useRef, useState, type FormEvent } from "react";
import Uppy from "@uppy/core";
import AwsS3 from "@uppy/aws-s3";
import { api } from "../../shared/api/asset-client";
import type { TextTrackRequest } from "../../../../../packages/contracts/mux";
import type { TextTrack } from "./Tracks";
import {
  signTrackPart,
  type TrackUploadSession,
} from "../../shared/api/audio-upload";
export const trackMessage = (cause: unknown) =>
  cause instanceof TypeError ||
  (cause instanceof Error && cause.name === "TimeoutError")
    ? "Could not confirm the operation. Check your connection and try again."
    : cause instanceof Error
      ? cause.message
      : "Could not complete the operation. Try again.";

export function TextTrackForm({
  track,
  apiKey,
  assetId,
  onSaved,
  onCancel,
  onAccepted = async () => {},
  resume = false,
}: {
  track?: TextTrack;
  apiKey: string;
  assetId: string;
  resume?: boolean;
  onAccepted?: () => Promise<void>;
  onSaved: (cancelled?: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [url, setUrl] = useState(""),
    [kind, setKind] = useState(track?.text_type ?? "subtitles");
  const [name, setName] = useState(track?.name ?? ""),
    [language, setLanguage] = useState(track?.language_code ?? "en"),
    [cc, setCc] = useState(track?.closed_captions ?? false),
    [reference, setReference] = useState(track?.passthrough ?? "");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const attempts = useRef(new Map<string, string>());
  const identity = (body: string) => {
    let key = attempts.current.get(body);
    if (!key) {
      key = crypto.randomUUID();
      attempts.current.set(body, key);
    }
    return key;
  };
  const [source, setSource] = useState<"url" | "file">(resume ? "file" : "url");
  const [file, setFile] = useState<File | null>(null),
    [percent, setPercent] = useState(0);
  const [phase, setPhase] = useState<
    "idle" | "uploading" | "failed" | "confirm" | "cancel"
  >("idle");
  const mounted = useRef(true),
    disposed = useRef(false),
    uploader = useRef<Uppy | null>(null),
    session = useRef<TrackUploadSession | null>(null),
    controller = useRef(new AbortController());
  const active = () => mounted.current && !disposed.current;
  const signal = () =>
    AbortSignal.any([controller.current.signal, AbortSignal.timeout(30000)]);
  const dispose = () => {
    disposed.current = true;
    uploader.current?.destroy();
    uploader.current = null;
  };
  useEffect(() => {
    mounted.current = true;
    disposed.current = false;
    controller.current = new AbortController();
    return () => {
      mounted.current = false;
      dispose();
      controller.current.abort();
    };
  }, []);
  const locked = busy || phase !== "idle";
  async function finalize() {
    if (!active() || !session.current) return;
    setBusy(true);
    setError("");
    try {
      await api(apiKey, `/v1/uploads/${session.current.uploadId}/complete`, {
        method: "POST",
        signal: signal(),
      });
      if (active()) await onSaved();
    } catch (cause) {
      if (active()) {
        setPhase("confirm");
        setError(trackMessage(cause));
      }
    } finally {
      if (active()) setBusy(false);
    }
  }
  async function cancelUpload() {
    if (!session.current) return;
    dispose();
    setPhase("cancel");
    setBusy(true);
    setError("");
    try {
      await api(apiKey, `/v1/uploads/${session.current.uploadId}`, {
        method: "DELETE",
        signal: signal(),
      });
      if (mounted.current) await onSaved(true);
    } catch (cause) {
      if (mounted.current) setError(trackMessage(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  async function upload(values: Record<string, unknown>) {
    if (!file || file.size < 1 || file.size > 5 * 1024 ** 2)
      throw new Error("Choose a text file between 1 byte and 5 MiB.");
    const fingerprint = Array.from(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
      ),
      (v) => v.toString(16).padStart(2, "0"),
    ).join("");
    if (!active()) return;
    let result: TrackUploadSession;
    if (resume && track?.upload) {
      const current = await api<TrackUploadSession>(
        apiKey,
        `/v1/uploads/${track.upload.id}`,
        { signal: signal() },
      );
      if (!active()) return;
      if (current.assetId !== assetId || current.trackId !== track.id)
        throw new Error(
          "The upload does not match this track. Close and refresh the list.",
        );
      if (current.status === "completed") {
        await onSaved();
        return;
      }
      if (
        current.filename !== file.name ||
        current.sizeBytes !== file.size ||
        current.fingerprint !== fingerprint
      )
        throw new Error(
          "This file does not match the pending upload. Select the original file.",
        );
      session.current = current;
      // A finished S3 multipart may survive while its API callback was lost.
      try {
        await api(apiKey, `/v1/uploads/${current.uploadId}/complete`, {
          method: "POST",
          signal: signal(),
        });
        if (active()) await onSaved();
        return;
      } catch (cause) {
        if (!active()) return;
        if ((cause as { code?: string }).code !== "UPLOAD_INCOMPLETE")
          throw cause;
      }
      result = await api<TrackUploadSession>(
        apiKey,
        `/v1/uploads/${current.uploadId}/prepare`,
        { method: "POST", signal: signal() },
      );
    } else {
      const body = JSON.stringify({
        ...values,
        text_type: kind,
        filename: file.name,
        sizeBytes: file.size,
        contentType: file.type || "application/octet-stream",
        fingerprint,
      });
      result = await api<TrackUploadSession>(
        apiKey,
        `/v1/assets/${assetId}/text-uploads`,
        {
          method: "POST",
          headers: { "Idempotency-Key": identity("file:" + body) },
          body,
          signal: signal(),
        },
      );
    }
    if (!active()) return;
    session.current = result;
    if (result.status === "completed") {
      await onSaved();
      return;
    }
    const instance = new Uppy({
      autoProceed: false,
      restrictions: {
        maxNumberOfFiles: 1,
        maxFileSize: 5 * 1024 ** 2,
        minFileSize: 1,
      },
    });
    uploader.current = instance;
    instance.use(AwsS3, {
      shouldUseMultipart: true,
      limit: 1,
      getChunkSize: () => result.partSize,
      generateObjectKey: (f) => String(f.meta.objectKey),
      signRequest: (r) => signTrackPart(apiKey, result.uploadId, r, active),
    });
    instance.on("progress", (value) => {
      if (active()) setPercent(value);
    });
    instance.on("upload-success", () => {
      if (active()) void finalize();
    });
    instance.on("upload-error", () => {
      if (active()) {
        setPhase("failed");
        setBusy(false);
        setError(
          "The upload was interrupted. Retry, or close this to resume from the track list.",
        );
      }
    });
    const id = instance.addFile({
      name: file.name,
      type: file.type || "application/octet-stream",
      data: file,
      meta: { objectKey: result.key },
    });
    instance.setFileState(id, {
      s3Multipart: { uploadId: result.s3UploadId, key: result.key },
    });
    setPhase("uploading");
    void onAccepted();
    void instance.upload().catch((cause) => {
      if (active()) {
        setBusy(false);
        setPhase("failed");
        setError(trackMessage(cause));
      }
    });
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (locked) return;
    setBusy(true);
    setError("");
    const values = {
      name: name.trim(),
      language_code: language.trim(),
      ...(kind === "subtitles" ? { closed_captions: cc } : {}),
      passthrough: reference,
    };
    const patch: Record<string, unknown> = {};
    if (track)
      for (const [key, value] of Object.entries(values))
        if (
          value !==
          (track[key as keyof TextTrack] ??
            (key === "closed_captions" ? false : ""))
        )
          patch[key] = value;
    const body = JSON.stringify(
      track
        ? patch
        : ({
            ...values,
            type: "text",
            text_type: kind,
            url: url.trim(),
          } satisfies TextTrackRequest),
    );
    const key = identity("url:" + body);
    try {
      if (resume || (!track && source === "file")) {
        await upload(values);
        return;
      }
      await api(
        apiKey,
        `/v1/assets/${assetId}/tracks${track ? "/" + track.id : ""}`,
        {
          method: track ? "PATCH" : "POST",
          headers: track ? {} : { "Idempotency-Key": key },
          body,
          signal: signal(),
        },
      );
      if (active()) await onSaved();
    } catch (cause) {
      if (active()) setError(trackMessage(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <form
      className="stack-form track-form"
      aria-label={
        resume
          ? "Resume text track"
          : track
            ? "Edit text track"
            : "Add text track"
      }
      onSubmit={submit}
      onChange={() => setError("")}
    >
      {(!track || resume) && (
        <>
          {!resume && (
            <fieldset className="audio-source">
              <legend>Track source</legend>
              <label>
                <input
                  type="radio"
                  name="text-source"
                  checked={source === "url"}
                  disabled={locked}
                  onChange={() => setSource("url")}
                />
                Public URL
              </label>
              <label>
                <input
                  type="radio"
                  name="text-source"
                  checked={source === "file"}
                  disabled={locked}
                  onChange={() => setSource("file")}
                />
                File
              </label>
            </fieldset>
          )}
          <label>
            Track type
            <select
              value={kind}
              disabled={locked || resume}
              onChange={(e) =>
                setKind(e.target.value as TextTrack["text_type"])
              }
            >
              <option value="subtitles">Subtitles</option>
              <option value="chapters">Chapters</option>
            </select>
          </label>
          {resume || source === "file" ? (
            <>
              <label>
                Text file
                <input
                  autoFocus
                  type="file"
                  accept=".srt,.vtt,text/vtt,application/x-subrip"
                  required={!session.current}
                  disabled={locked}
                  onChange={(e) => {
                    setFile(e.target.files?.[0] ?? null);
                    setError("");
                  }}
                />
              </label>
              <p className="field-help">
                {resume
                  ? `Select the original file “${track?.upload?.filename}”.`
                  : "SRT or WebVTT in UTF-8, up to 5 MiB."}{" "}
                Closing preserves accepted uploads so you can resume them from
                the list.
              </p>
            </>
          ) : (
            <>
              <label>
                Text file URL
                <input
                  autoFocus
                  type="url"
                  required
                  maxLength={8192}
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  disabled={locked || resume}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://example.com/subtitles.vtt"
                  aria-describedby="track-source-help"
                />
              </label>
              <p id="track-source-help" className="field-help">
                Public SRT or WebVTT file in UTF-8, up to 5 MiB.
              </p>
            </>
          )}
        </>
      )}
      <label>
        Track name
        <input
          autoFocus={Boolean(track) && !resume}
          required
          maxLength={256}
          value={name}
          disabled={locked || resume}
          onChange={(e) => setName(e.target.value)}
          placeholder={kind === "chapters" ? "English chapters" : "English"}
        />
      </label>
      <label>
        Language code
        <input
          required
          maxLength={128}
          value={language}
          disabled={locked || resume}
          onChange={(e) => setLanguage(e.target.value)}
          aria-describedby="track-language-help"
          spellCheck={false}
        />
      </label>
      <p id="track-language-help" className="field-help">
        For example, en for English or es for Spanish.
      </p>
      {kind === "subtitles" && (
        <label className="track-checkbox">
          <input
            type="checkbox"
            checked={cc}
            disabled={locked || resume}
            onChange={(e) => setCc(e.target.checked)}
          />
          <span>Includes sounds and speaker names (CC)</span>
        </label>
      )}
      <label>
        Track reference (optional)
        <input
          maxLength={255}
          value={reference}
          disabled={locked || resume}
          onChange={(e) => setReference(e.target.value)}
        />
      </label>
      {phase !== "idle" && (
        <div className="audio-progress">
          <label htmlFor="text-upload-progress">
            {phase === "cancel"
              ? "Cancellation awaiting confirmation."
              : phase === "confirm"
                ? "File uploaded; confirmation pending."
                : `Text upload: ${percent}%`}
          </label>
          <progress id="text-upload-progress" max={100} value={percent} />
          <p className="field-help">
            You can close this and resume from the track list.
          </p>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="row-actions">
        {phase === "idle" && (
          <button className="primary" disabled={busy}>
            {busy
              ? "Saving…"
              : resume
                ? "Resume track"
                : track
                  ? "Save track"
                  : source === "file"
                    ? "Upload track"
                    : "Create track"}
          </button>
        )}
        {(phase === "failed" || phase === "confirm") && (
          <button
            className="primary"
            type="button"
            disabled={busy}
            onClick={() => {
              setError("");
              if (phase === "confirm") void finalize();
              else {
                setPhase("uploading");
                void uploader.current?.retryAll().catch((cause) => {
                  if (active()) {
                    setPhase("failed");
                    setError(trackMessage(cause));
                  }
                });
              }
            }}
          >
            {phase === "confirm" ? "Retry confirmation" : "Retry upload"}
          </button>
        )}
        <button className="secondary" type="button" onClick={onCancel}>
          {resume || (!track && source === "file") ? "Close" : "Cancel track"}
        </button>
        {session.current && (
          <button
            className="delete-button track-action"
            type="button"
            disabled={busy}
            onClick={() => void cancelUpload()}
          >
            {phase === "cancel" ? "Retry cancellation" : "Cancel text upload"}
          </button>
        )}
      </div>
    </form>
  );
}
