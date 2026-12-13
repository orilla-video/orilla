import { useEffect, useRef, useState, type FormEvent } from "react";
import Uppy from "@uppy/core";
import AwsS3 from "@uppy/aws-s3";
import { api } from "../../shared/api/asset-client";
import { audioMessage, type AudioTrack } from "./AudioTracks";
import {
  fileFingerprint,
  signAudioPart,
  type AudioUploadSession,
} from "../../shared/api/audio-upload";
export function AudioTrackForm({
  assetId,
  apiKey,
  track,
  resume,
  onSaved,
  onAccepted,
  onClose,
}: {
  assetId: string;
  apiKey: string;
  track?: AudioTrack;
  resume?: boolean;
  onSaved: () => Promise<void>;
  onAccepted: () => Promise<void>;
  onClose: () => void;
}) {
  const edit = Boolean(track && !resume),
    [mode, setMode] = useState<"file" | "url">("file"),
    [name, setName] = useState(track?.name ?? ""),
    [language, setLanguage] = useState(track?.language_code ?? ""),
    [url, setUrl] = useState(""),
    [file, setFile] = useState<File | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [percent, setPercent] = useState(0),
    [phase, setPhase] = useState<
      "idle" | "uploading" | "failed" | "confirm" | "cancel"
    >("idle");
  const mounted = useRef(true),
    disposed = useRef(false),
    uploader = useRef<Uppy | null>(null),
    session = useRef<AudioUploadSession | null>(null),
    attempt = useRef<{ body: string; key: string } | null>(null),
    first = useRef<HTMLInputElement>(null);
  const dispose = () => {
    disposed.current = true;
    uploader.current?.destroy();
    uploader.current = null;
  };
  useEffect(() => {
    mounted.current = true;
    first.current?.focus();
    return () => {
      mounted.current = false;
      dispose();
    };
  }, []);
  async function finalize() {
    if (!session.current) return;
    setBusy(true);
    try {
      await api(apiKey, `/v1/uploads/${session.current.uploadId}/complete`, {
        method: "POST",
        signal: AbortSignal.timeout(30000),
      });
      if (mounted.current) await onSaved();
    } catch (cause) {
      if (mounted.current) {
        setPhase("confirm");
        setError(audioMessage(cause));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  async function cancel() {
    if (!session.current) return;
    setPhase("cancel");
    dispose();
    setBusy(true);
    setError("");
    try {
      await api(apiKey, `/v1/uploads/${session.current.uploadId}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(30000),
      });
      if (mounted.current) await onSaved();
    } catch (cause) {
      if (mounted.current) setError(audioMessage(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || phase !== "idle") return;
    setBusy(true);
    setError("");
    try {
      if (edit || mode === "url") {
        const body = JSON.stringify(
          edit
            ? { name: name.trim(), language_code: language.trim() }
            : {
                type: "audio",
                url: url.trim(),
                name: name.trim() || undefined,
                language_code: language.trim(),
              },
        );
        if (attempt.current?.body !== body)
          attempt.current = { body, key: crypto.randomUUID() };
        await api(
          apiKey,
          `/v1/assets/${assetId}/audio-tracks${edit ? "/" + track!.id : ""}`,
          {
            method: edit ? "PATCH" : "POST",
            headers: edit ? {} : { "Idempotency-Key": attempt.current.key },
            body,
            signal: AbortSignal.timeout(30000),
          },
        );
        if (mounted.current) await onSaved();
        return;
      }
      if (!file || !file.size || file.size > 5 * 1024 ** 3)
        throw new Error("Choose an audio file between 1 byte and 5 GiB.");
      const fingerprint = await fileFingerprint(file);
      if (!mounted.current) return;
      let result: AudioUploadSession;
      if (resume && track?.upload) {
        const pending = track.upload;
        if (
          file.name !== pending.filename ||
          file.size !== pending.sizeBytes ||
          fingerprint !== pending.fingerprint
        )
          throw new Error(
            "This file does not match the pending upload. Select the original file.",
          );
        const current = await api<AudioUploadSession>(
          apiKey,
          `/v1/uploads/${pending.id}`,
        );
        if (!mounted.current) return;
        if (current.status === "completed") {
          await onSaved();
          return;
        }
        result = await api<AudioUploadSession>(
          apiKey,
          `/v1/uploads/${pending.id}/prepare`,
          { method: "POST", signal: AbortSignal.timeout(30000) },
        );
      } else {
        const body = JSON.stringify({
          filename: file.name,
          sizeBytes: file.size,
          contentType: file.type || "application/octet-stream",
          fingerprint,
          language_code: language.trim(),
          name: name.trim() || undefined,
        });
        if (attempt.current?.body !== body)
          attempt.current = { body, key: crypto.randomUUID() };
        // An accepted session remains discoverable through the track list even after closing this form.
        result = await api<AudioUploadSession>(
          apiKey,
          `/v1/assets/${assetId}/audio-uploads`,
          {
            method: "POST",
            headers: { "Idempotency-Key": attempt.current.key },
            body,
            signal: AbortSignal.timeout(30000),
          },
        );
      }
      if (!mounted.current) return;
      session.current = result;
      if (result.status === "completed") {
        await onSaved();
        return;
      }
      disposed.current = false;
      const instance = new Uppy({
        autoProceed: false,
        restrictions: {
          maxNumberOfFiles: 1,
          maxFileSize: 5 * 1024 ** 3,
          minFileSize: 1,
        },
      });
      uploader.current = instance;
      instance.use(AwsS3, {
        shouldUseMultipart: true,
        limit: 1,
        getChunkSize: () => result.partSize,
        generateObjectKey: (f) => String(f.meta.objectKey),
        signRequest: (r) =>
          signAudioPart(
            apiKey,
            result.uploadId,
            r,
            () => !disposed.current && mounted.current,
          ),
      });
      instance.on("progress", (value) => {
        if (mounted.current) setPercent(value);
      });
      instance.on("upload-success", () => {
        if (mounted.current) void finalize();
      });
      instance.on("upload-error", () => {
        if (mounted.current) {
          setBusy(false);
          setPhase("failed");
          setError(
            "The upload was interrupted. Retry, or close and select the file again to continue.",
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
        if (mounted.current) {
          setBusy(false);
          setPhase("failed");
          setError(audioMessage(cause));
        }
      });
    } catch (cause) {
      if (mounted.current) setError(audioMessage(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  const locked = busy || phase !== "idle";
  return (
    <form
      className="stack-form track-form"
      aria-label={edit ? "Edit audio" : resume ? "Resume audio" : "Add audio"}
      onSubmit={submit}
    >
      {!edit && !resume && (
        <fieldset className="audio-source">
          <legend>Audio source</legend>
          <label>
            <input
              type="radio"
              name="audio-source"
              checked={mode === "file"}
              disabled={locked}
              onChange={() => setMode("file")}
            />
            File
          </label>
          <label>
            <input
              type="radio"
              name="audio-source"
              checked={mode === "url"}
              disabled={locked}
              onChange={() => setMode("url")}
            />
            Public URL
          </label>
        </fieldset>
      )}
      <label>
        Audio name
        <input
          ref={first}
          value={name}
          maxLength={256}
          required={edit}
          disabled={locked || resume}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {!edit && !resume && (
        <p className="field-help">
          Optional. Leave blank to use the language name.
        </p>
      )}
      <label>
        Language code
        <input
          value={language}
          required
          maxLength={64}
          placeholder="en, es, pt-BR"
          disabled={locked || resume}
          onChange={(e) => setLanguage(e.target.value)}
          autoCapitalize="none"
          spellCheck={false}
        />
      </label>
      {!edit &&
        (resume || mode === "file" ? (
          <>
            <label>
              Audio file
              <input
                type="file"
                accept="audio/*,.wav,.mp3,.m4a,.aac,.flac,.aiff"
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
                ? `Select the original file “${track?.upload?.filename}”. Previously uploaded parts will be preserved.`
                : "Up to 5 GiB. The audio will be adjusted to the main file's duration."}
            </p>
          </>
        ) : (
          <label>
            Audio file URL
            <input
              type="url"
              value={url}
              required
              disabled={locked}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://…"
            />
          </label>
        ))}
      {phase !== "idle" && (
        <div className="audio-progress">
          <label htmlFor="audio-progress">
            {phase === "cancel"
              ? "Cancellation awaiting confirmation."
              : phase === "confirm"
                ? "File uploaded; confirmation pending."
                : `Audio upload: ${percent}%`}
          </label>
          <progress id="audio-progress" max={100} value={percent} />
          <p className="field-help">
            You can close this and resume the upload from the audio list.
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
          <button className="primary" type="submit" disabled={busy}>
            {busy
              ? "Saving…"
              : edit
                ? "Save audio"
                : resume
                  ? "Resume audio"
                  : mode === "file"
                    ? "Upload audio"
                    : "Create audio"}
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
                  if (mounted.current) {
                    setPhase("failed");
                    setError(audioMessage(cause));
                  }
                });
              }
            }}
          >
            Retry upload
          </button>
        )}
        <button className="secondary" type="button" onClick={onClose}>
          Close
        </button>
        {session.current && (
          <button
            className="delete-button track-action"
            type="button"
            disabled={busy}
            onClick={() => void cancel()}
          >
            {phase === "cancel" ? "Retry cancellation" : "Cancel audio upload"}
          </button>
        )}
      </div>
    </form>
  );
}
