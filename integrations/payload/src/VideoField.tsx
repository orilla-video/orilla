"use client";

import { OrillaPlayer, type Playback } from "@orilla-video/player";
import "@orilla-video/player/style.css";
import { uploadFile } from "@orilla-video/sdk/upload";
import { useConfig, useDocumentInfo, useField } from "@payloadcms/ui";
import { useCallback, useEffect, useRef, useState } from "react";

interface Choice {
  id: string;
  status: string;
  title: string;
}
interface Details {
  status: "ready" | "preparing" | "errored";
  preview?: Playback;
}

export function VideoField({
  path,
  endpoint,
  label,
  readOnly,
}: {
  path: string;
  endpoint: string;
  label: string;
  readOnly?: boolean;
}) {
  const { value, setValue, disabled, errorMessage, showError } = useField<
    string | null
  >({ path });
  const { id: documentId } = useDocumentInfo();
  const {
    config: {
      routes: { api },
    },
  } = useConfig();
  const [items, setItems] = useState<Choice[]>([]);
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [details, setDetails] = useState<Details>();
  const [problem, setProblem] = useState("");
  const [progress, setProgress] = useState<number>();
  const active = useRef<AbortController | null>(null);
  const locked = readOnly || disabled || progress !== undefined;
  const call = useCallback(
    async <T,>(input: object, signal: AbortSignal): Promise<T> => {
      const result = await fetch(api + endpoint, {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input, documentId }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      });
      const data = await result.json();
      if (!result.ok)
        throw new Error(data.message ?? "Unable to access the video library.");
      return data;
    },
    [api, endpoint, documentId],
  );

  useEffect(() => {
    const request = new AbortController();
    setItems([]);
    call<{ items: Choice[] }>({ action: "list", page }, request.signal)
      .then(({ items }) => {
        if (!request.signal.aborted) setItems(items);
      })
      .catch(() => {
        if (!request.signal.aborted)
          setProblem("Unable to load the video library.");
      });
    return () => request.abort();
  }, [call, page, reload]);

  useEffect(() => {
    setDetails(undefined);
    setProblem("");
    if (!value) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    const inspect = async () => {
      try {
        const info = await call<Details>(
          { action: "inspect", assetId: value },
          request.signal,
        );
        if (request.signal.aborted) return;
        setDetails(info);
        if (info.status === "preparing") {
          if (++attempts < 120) timer = setTimeout(inspect, 3000);
          else
            setProblem(
              "Processing is taking longer than expected. Refresh to check again.",
            );
        }
      } catch {
        if (!request.signal.aborted) setProblem("Unable to load this video.");
      }
    };
    void inspect();
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [value, call, reload]);

  useEffect(() => () => active.current?.abort(), []);

  async function upload(file: File) {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setProblem("");
    setProgress(0);
    try {
      const { id, url } = await call<{ id: string; url: string }>(
        { action: "upload", title: file.name },
        request.signal,
      );
      await uploadFile(url, file, {
        signal: request.signal,
        onProgress: (bytes, total) =>
          setProgress(Math.round((100 * bytes) / total)),
      });
      const result = await call<{ id: string }>(
        { action: "resolve", uploadId: id },
        request.signal,
      );
      if (!request.signal.aborted) {
        setValue(result.id);
        setReload((n) => n + 1);
      }
    } catch {
      if (!request.signal.aborted)
        setProblem("Upload failed. Check the library before trying again.");
    } finally {
      active.current = null;
      setProgress(undefined);
    }
  }

  return (
    <fieldset>
      <legend>{label}</legend>
      <label>
        Choose a video
        <select
          disabled={locked}
          value={value ?? ""}
          onChange={(e) => setValue(e.target.value || null)}
        >
          <option value="">No video</option>
          {value && !items.some((item) => item.id === value) && (
            <option value={value}>{value}</option>
          )}
          {items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title} ({item.status})
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        disabled={page === 1}
        onClick={() => setPage(page - 1)}
      >
        Previous
      </button>
      <button
        type="button"
        disabled={items.length < 20}
        onClick={() => setPage(page + 1)}
      >
        Next
      </button>
      <button type="button" onClick={() => setReload((n) => n + 1)}>
        Refresh
      </button>
      <div>
        <label>
          Upload a video
          <input
            type="file"
            accept="video/*"
            disabled={locked}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void upload(file);
            }}
          />
        </label>
        {progress !== undefined && (
          <label>
            Uploading {progress}% <progress max="100" value={progress} />
          </label>
        )}
        {value && (
          <button
            type="button"
            disabled={locked}
            onClick={() => setValue(null)}
          >
            Remove reference
          </button>
        )}
      </div>
      {details?.status === "preparing" && (
        <p role="status">Processing video…</p>
      )}
      {details?.status === "errored" && (
        <p role="alert">Processing failed. Select another video.</p>
      )}
      {details?.status === "ready" && !details.preview && (
        <p>Ready. No playback ID is available.</p>
      )}
      {details?.preview && (
        <OrillaPlayer
          descriptor={details.preview}
          analytics={false}
          onPlaybackError={() =>
            setProblem("Preview unavailable. Refresh to request a new link.")
          }
        />
      )}
      {problem && <p role="alert">{problem}</p>}
      {showError && <p role="alert">{errorMessage}</p>}
    </fieldset>
  );
}
