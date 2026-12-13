import { useCallback, useEffect, useRef, useState } from "react";
import Uppy from "@uppy/core";
import Dashboard from "@uppy/dashboard";
import AwsS3 from "@uppy/aws-s3";
import { api } from "../../shared/api/asset-client";
import {
  Watermarks,
  validateWatermarks,
  type OverlayInput,
} from "./Watermarks";
import { TestMode } from "./TestMode";
import { AudioNormalization } from "./AudioNormalization";
import {
  ResolutionSelect,
  type ResolutionTier,
} from "../../shared/ui/ResolutionSelect";
import { Icon } from "./Icon";
import { bytes, date, errorMessage } from "./formatters";
import {
  fingerprint,
  getSaved,
  saveUploads,
  type UploadSession,
  type SavedUpload,
} from "./upload-persistence";

export function Uploader({
  apiKey,
  visible,
  onUploaded,
  onActive,
}: {
  apiKey: string;
  visible: boolean;
  onUploaded: (id: string) => void;
  onActive: (active: boolean) => void;
}) {
  const [title, setTitle] = useState("");
  const [resolution, setResolution] = useState<ResolutionTier>("1080p");
  const [audioOnly, setAudioOnly] = useState(false);
  const [normalizeAudio, setNormalizeAudio] = useState(false);
  const [watermarks, setWatermarks] = useState<OverlayInput[]>([]);
  const reservationAttempts = useRef(new Map<string, string>());
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [hasFile, setHasFile] = useState(false);
  const [testMode, setTestMode] = useState(false);
  const [saved, setSaved] = useState<SavedUpload[]>(getSaved);
  const [resume, setResume] = useState<SavedUpload | null>(null);
  const [resumeVerified, setResumeVerified] = useState(false);
  const [finalizeId, setFinalizeId] = useState<string | null>(null);
  const dashboard = useRef<HTMLDivElement>(null);
  const uploader = useRef<Uppy | null>(null);
  const sessions = useRef(new Map<string, SavedUpload>());
  const resumeRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      resumeRequest.current?.abort();
      resumeRequest.current = null;
    },
    [],
  );
  useEffect(() => {
    if (!visible) {
      resumeRequest.current?.abort();
      resumeRequest.current = null;
      setPreparing(false);
    }
  }, [visible]);
  const completion = useRef(onUploaded);
  const activity = useRef(onActive);
  completion.current = onUploaded;
  activity.current = onActive;
  useEffect(() => {
    activity.current(preparing || transferring);
  }, [preparing, transferring]);
  useEffect(() => () => activity.current(false), []);
  const discardSaved = useCallback((uploadId: string) => {
    const pending = getSaved().filter((item) => item.uploadId !== uploadId);
    saveUploads(pending);
    setSaved(pending);
  }, []);
  function prepareNextUpload() {
    resumeRequest.current?.abort();
    resumeRequest.current = null;
    const instance = uploader.current;
    instance?.getFiles().forEach((file) => instance.removeFile(file.id));
    sessions.current.clear();
    setHasFile(false);
    setResume(null);
    setResumeVerified(false);
    setAudioOnly(false);
    setNormalizeAudio(false);
    setWatermarks([]);
    setTestMode(false);
    setResolution("1080p");
    setTitle("");
    setMessage("");
    setError("");
    setFinalizeId(null);
    setPreparing(false);
  }
  async function chooseResume(cached: SavedUpload) {
    resumeRequest.current?.abort();
    const controller = new AbortController();
    resumeRequest.current = controller;
    setPreparing(true);
    setError("");
    setMessage("");
    setResume(cached);
    setWatermarks([]);
    setResumeVerified(false);
    try {
      const server = await api<UploadSession>(
        apiKey,
        `/v1/uploads/${cached.uploadId}`,
        {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
        },
      );
      if (controller.signal.aborted || resumeRequest.current !== controller)
        return;
      if (
        typeof server.test !== "boolean" ||
        typeof server.normalize_audio !== "boolean" ||
        !["1080p", "1440p", "2160p"].includes(server.max_resolution_tier ?? "")
      )
        throw new Error("Could not verify the settings. Try again.");
      if (server.status === "completed") {
        discardSaved(cached.uploadId);
        setResume(null);
        setMessage(
          "The upload was already complete. You can find it in the library.",
        );
        completion.current(server.assetId);
        return;
      }
      if (server.status !== "uploading")
        throw new Error(
          "This upload is no longer active. Refresh the library or upload the file again.",
        );
      const session = {
        ...cached,
        ...server,
        testMode: server.test,
        normalizeAudio: server.normalize_audio,
        maxResolutionTier: server.max_resolution_tier,
      };
      const pending = getSaved().map((item) =>
        item.uploadId === session.uploadId ? session : item,
      );
      saveUploads(pending);
      setSaved(pending);
      setResume(session);
      setResumeVerified(true);
      setNormalizeAudio(server.normalize_audio);
      setWatermarks(server.overlays ?? []);
      setTestMode(server.test);
      setAudioOnly(Boolean(session.audioOnly));
      setTitle(session.title);
      setResolution(server.max_resolution_tier!);
    } catch (cause) {
      if (!controller.signal.aborted && resumeRequest.current === controller)
        setError(errorMessage(cause));
    } finally {
      if (resumeRequest.current === controller) {
        resumeRequest.current = null;
        setPreparing(false);
      }
    }
  }
  const finalize = useCallback(
    async (session: SavedUpload) => {
      try {
        await api(apiKey, `/v1/uploads/${session.uploadId}/complete`, {
          method: "POST",
        });
        discardSaved(session.uploadId);
        setFinalizeId(null);
        setMessage("Upload received. We are preparing the video for playback.");
        completion.current(session.assetId);
        setTransferring(false);
      } catch (cause) {
        setError(
          `The file reached storage, but upload confirmation is pending. ${errorMessage(cause)}`,
        );
        setFinalizeId(session.uploadId);
      }
    },
    [apiKey, discardSaved],
  );
  useEffect(() => {
    const instance = new Uppy({
      autoProceed: false,
      restrictions: {
        maxNumberOfFiles: 1,
        maxFileSize: 5 * 1024 ** 3,
        minFileSize: 1,
      },
      locale: {
        pluralize: (count: number) => (count === 1 ? 0 : 1),
        strings: {
          exceedsSize: "%{file} exceeds the maximum size of %{size}.",
          failedToUpload: "Could not upload %{file}",
          noInternetConnection: "No Internet connection",
          connectedToInternet: "Connection restored",
          noDuplicates: "This file is already selected.",
          youCanOnlyUploadX: {
            0: "You can only upload one file at a time.",
            1: "You can only upload one file at a time.",
          },
        },
      },
    });
    instance.use(Dashboard, {
      target: dashboard.current!,
      inline: true,
      height: 220,
      disableLocalFiles: true,
      disableThumbnailGenerator: true,
      hideUploadButton: true,
      hideCancelButton: true,
      hideProgressDetails: false,
      proudlyDisplayPoweredByUppy: false,
      showRemoveButtonAfterComplete: false,
      locale: {
        strings: {
          dashboardTitle: "Upload progress",
          uploadComplete: "Upload complete",
          uploading: "Uploading",
          complete: "Complete",
          uploadFailed: "Upload failed",
          paused: "Paused",
          retry: "Retry",
          pause: "Pause",
          resume: "Resume",
          done: "Ready",
          pauseUpload: "Pause upload",
          resumeUpload: "Resume upload",
          retryUpload: "Retry upload",
          cancelUpload: "Cancel upload",
          removeFile: "Remove file",
          error: "Error",
          uploadPaused: "Upload paused",
          dataUploadedOfTotal: "%{complete} of %{total}",
          dataUploadedOfUnknown: "%{complete} uploaded",
          xTimeLeft: "%{time} left",
          filesUploadedOfTotal: {
            0: "%{complete} of %{smart_count} file",
            1: "%{complete} of %{smart_count} files",
          },
          uploadingXFiles: {
            0: "Uploading %{smart_count} file",
            1: "Uploading %{smart_count} files",
          },
          processingXFiles: {
            0: "Preparing %{smart_count} file",
            1: "Preparing %{smart_count} files",
          },
          showErrorDetails: "View error details",
          addMore: "Add another",
        },
      },
    });
    instance.use(AwsS3, {
      shouldUseMultipart: true,
      limit: 1,
      getChunkSize: () =>
        [...sessions.current.values()][0]?.partSize || 8 * 1024 ** 2,
      generateObjectKey: (file) => String(file.meta.objectKey),
      signRequest: async (request) => {
        const session = sessions.current.get(request.key);
        if (!session)
          throw new Error(
            "The upload session is no longer available. Select the file again.",
          );
        return api<{
          url: string;
          key?: string;
          headers?: Record<string, string>;
        }>(apiKey, `/v1/uploads/${session.uploadId}/sign`, {
          method: "POST",
          body: JSON.stringify(request),
        });
      },
    });
    instance.on("upload-success", (file) => {
      if (!file) return;
      const session = sessions.current.get(String(file.meta.objectKey));
      if (session) void finalize(session);
    });
    instance.on("upload-error", (_file, cause) =>
      setError(
        `The upload was interrupted. You can retry here or select the file again after reloading. ${errorMessage(cause)}`,
      ),
    );
    uploader.current = instance;
    return () => {
      instance.destroy();
      uploader.current = null;
    };
  }, [apiKey, finalize]);
  async function selectFile(file: File) {
    if (resume && !resumeVerified) return;
    resumeRequest.current?.abort();
    const controller = new AbortController();
    resumeRequest.current = controller;
    const current = () =>
      !controller.signal.aborted && resumeRequest.current === controller;
    const audio =
      file.type.startsWith("audio/") ||
      /\.(mp3|wav|flac|m4a|aac|aiff)$/i.test(file.name);
    setAudioOnly(audio);
    setPreparing(true);
    setError("");
    setMessage("");
    try {
      if (file.size === 0 || file.size > 5 * 1024 ** 3)
        throw new Error("Choose a file between 1 byte and 5 GiB.");
      const images = validateWatermarks(watermarks);
      if (audio && images.length)
        throw new Error(
          "Watermarks apply only to video. Remove the images to upload audio only.",
        );
      const signature = await fingerprint(file);
      if (!current()) return;
      let session: SavedUpload;
      if (resume) {
        if (
          resume.filename !== file.name ||
          Number(resume.sizeBytes) !== file.size ||
          resume.fingerprint !== signature
        )
          throw new Error(
            "This file does not match the pending upload. Select the original file.",
          );
        const server = await api<UploadSession>(
          apiKey,
          `/v1/uploads/${resume.uploadId}`,
          {
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(15000),
            ]),
          },
        );
        if (!current()) return;
        if (server.status === "completed") {
          discardSaved(resume.uploadId);
          setResume(null);
          setMessage(
            "The upload was already complete. You can find the video in the library.",
          );
          completion.current(server.assetId);
          return;
        }
        if (
          server.status !== "uploading" &&
          server.status !== "created" &&
          server.status !== "pending"
        ) {
          discardSaved(resume.uploadId);
          setResume(null);
          throw new Error(
            "This upload is no longer active. Refresh the library or upload the file again.",
          );
        }
        if (
          typeof server.test !== "boolean" ||
          server.test !== resume.testMode ||
          typeof server.normalize_audio !== "boolean" ||
          server.normalize_audio !== resume.normalizeAudio ||
          server.max_resolution_tier !== resume.maxResolutionTier
        )
          throw new Error(
            "Could not verify this upload's settings. Resume it again.",
          );
        session = {
          ...resume,
          ...server,
          testMode: server.test,
          normalizeAudio: server.normalize_audio,
        };
      } else {
        const body = JSON.stringify({
          filename: file.name,
          sizeBytes: file.size,
          contentType: file.type || "application/octet-stream",
          title: title.trim() || file.name.replace(/\.[^.]+$/, ""),
          max_resolution_tier: resolution,
          test: testMode,
          normalize_audio: normalizeAudio,
          overlays: images,
        });
        const identity = body + signature;
        if (!reservationAttempts.current.has(identity))
          reservationAttempts.current.set(identity, crypto.randomUUID());
        const result = await api<UploadSession>(apiKey, "/v1/uploads", {
          method: "POST",
          // Keep the response after closing: an accepted upload must remain resumable.
          signal: AbortSignal.timeout(15000),
          headers: {
            "Idempotency-Key": reservationAttempts.current.get(identity)!,
          },
          body,
        });
        reservationAttempts.current.delete(identity);
        session = {
          ...result,
          overlays: images,
          filename: file.name,
          fingerprint: signature,
          title: title.trim() || file.name,
          maxResolutionTier: resolution,
          audioOnly: audio,
          normalizeAudio,
          testMode,
        };
      }
      const pending = [
        ...getSaved().filter((item) => item.uploadId !== session.uploadId),
        session,
      ];
      saveUploads(pending);
      if (!current()) {
        // Closing or switching may cancel local preparation after the server commits.
        if (uploader.current) setSaved(pending);
        return;
      }
      const instance = uploader.current!;
      instance.getFiles().forEach((old) => instance.removeFile(old.id));
      sessions.current.clear();
      sessions.current.set(session.key, session);
      setSaved(pending);
      const id = instance.addFile({
        name: file.name,
        type: file.type || "application/octet-stream",
        data: file,
        meta: { objectKey: session.key },
      });
      instance.setFileState(id, {
        s3Multipart: { uploadId: session.s3UploadId, key: session.key },
      });
      setHasFile(true);
      setResume(null);
      setTransferring(true);
      void instance.upload().catch((cause) => setError(errorMessage(cause)));
    } catch (cause) {
      if (current()) setError(errorMessage(cause));
    } finally {
      if (resumeRequest.current === controller) {
        resumeRequest.current = null;
        setPreparing(false);
      }
    }
  }
  return (
    <section aria-labelledby="upload-heading">
      <div className="upload-heading">
        <div>
          <h2 id="upload-heading">
            {resume ? "Resume an upload" : "Upload a video"}
          </h2>
          <p>
            {resume
              ? `Select again: ${resume.filename}. We will continue with the remaining parts.`
              : "Video or audio up to 5 GiB. Playback is prepared after upload."}
          </p>
        </div>
        <Icon name="upload" size={24} />
      </div>
      {!audioOnly && !resume?.audioOnly && (
        <ResolutionSelect
          value={resolution}
          onChange={setResolution}
          disabled={preparing || Boolean(resume) || (hasFile && !message)}
        />
      )}
      <AudioNormalization
        value={normalizeAudio}
        onChange={setNormalizeAudio}
        disabled={preparing}
        locked={Boolean(resume) || hasFile}
        unverified={Boolean(resume) && !resumeVerified}
      />
      <TestMode
        value={testMode}
        onChange={setTestMode}
        disabled={preparing}
        locked={Boolean(resume) || hasFile}
        unverified={Boolean(resume) && !resumeVerified}
      />
      <Watermarks
        value={watermarks}
        onChange={setWatermarks}
        disabled={preparing}
        locked={Boolean(resume) || hasFile}
        unverified={Boolean(resume) && !resumeVerified}
      />
      <div className="upload-fields">
        <label className="title-field">
          Video title
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={200}
            placeholder="Leave blank to use the filename"
            disabled={preparing || Boolean(resume) || (hasFile && !message)}
          />
        </label>
        <label
          className={`file-picker secondary ${preparing || (resume && !resumeVerified) || (hasFile && !message && !finalizeId) ? "disabled" : ""}`}
        >
          <Icon name="upload" size={18} />
          {preparing
            ? "Preparing…"
            : resume
              ? "Select original file"
              : "Select file"}
          <input
            type="file"
            accept="video/*,audio/*,.mkv,.mov,.webm,.avi,.m4v,.mp4,.mp3,.wav,.flac,.m4a,.ogg,.aac,.aiff"
            disabled={
              preparing ||
              Boolean(resume && !resumeVerified) ||
              (hasFile && !message && !finalizeId)
            }
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void selectFile(file);
            }}
          />
        </label>
      </div>
      <div
        ref={dashboard}
        className={hasFile ? "upload-progress" : "upload-progress hidden"}
      />
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {finalizeId && (
        <button
          className="secondary"
          onClick={() => {
            const session = [...sessions.current.values()].find(
              (item) => item.uploadId === finalizeId,
            );
            if (session) void finalize(session);
          }}
        >
          Confirm upload again
        </button>
      )}
      {message && (
        <p className="success" role="status">
          <Icon name="check" size={18} />
          {message}
        </p>
      )}
      {hasFile && message && !preparing && (
        <button
          type="button"
          className="text-button"
          onClick={prepareNextUpload}
        >
          Upload another file
        </button>
      )}
      {saved.length > 0 && !hasFile && (
        <div className="pending-uploads">
          <h3>Pending uploads in this browser</h3>
          {saved.map((session) => (
            <div className="pending-row" key={session.uploadId}>
              <span>
                <strong>{session.filename}</strong>
                <small>
                  {bytes(session.sizeBytes)} · Available until{" "}
                  {date(session.expiresAt)}
                </small>
              </span>
              <button
                className="text-button"
                onClick={() => void chooseResume(session)}
              >
                Resume
              </button>
            </div>
          ))}
          {resume && (
            <button className="text-button" onClick={prepareNextUpload}>
              Upload another file
            </button>
          )}
          <p className="field-help">
            Keep the original file. We only store session details, not the
            video.
          </p>
        </div>
      )}
    </section>
  );
}
