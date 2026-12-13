import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  VideoPlayer,
  type Playback,
} from "../../../packages/player/src/VideoPlayer.js";
import { attachPlayerBridge } from "./bridge.js";
import "./style.css";

function readOptions() {
  const query = new URLSearchParams(location.search);
  const allowed = [
    "native-token",
    "playback-token",
    "thumbnail-token",
    "storyboard-token",
    "autoplay",
    "muted",
    "loop",
    "start-time",
    "max_resolution",
    "min_resolution",
    "rendition_order",
    "asset_start_time",
    "asset_end_time",
  ];
  for (const key of query.keys())
    if (!allowed.includes(key) || query.getAll(key).length !== 1)
      throw new Error(
        "The link contains unsupported options. Request a new link.",
      );
  const flag = (key: string) => {
    const value = query.get(key);
    if (value !== null && !["", "true", "false"].includes(value))
      throw new Error("The link contains invalid options. Request a new link.");
    return value !== null && value !== "false";
  };
  const start = query.get("start-time"),
    startTime = start === null ? 0 : Number(start);
  if (!Number.isFinite(startTime) || startTime < 0 || start === "")
    throw new Error("The video start time is invalid. Request a new link.");
  const tokens = new URLSearchParams();
  for (const key of allowed.filter(
    (k) =>
      k.endsWith("-token") ||
      [
        "max_resolution",
        "min_resolution",
        "rendition_order",
        "asset_start_time",
        "asset_end_time",
      ].includes(k),
  ))
    if (query.has(key)) tokens.set(key, query.get(key)!);
  const context = document.querySelector<HTMLMetaElement>(
    'meta[name="orilla-embed-context"]',
  )?.content;
  if (context) tokens.set("embed-context", context);
  return {
    muted: flag("muted"),
    autoplay: flag("autoplay"),
    loop: flag("loop"),
    startTime,
    tokens,
  };
}
function Embed() {
  const [descriptor, setDescriptor] = useState<Playback>();
  const [error, setError] = useState("");
  const options = useRef<ReturnType<typeof readOptions> | undefined>(undefined);
  const bridge = useRef<ReturnType<typeof attachPlayerBridge> | undefined>(
    undefined,
  );
  const reportError = useCallback(() => bridge.current?.error(), []);
  const cleanup = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!error) return;
    // Invalid descriptors still complete the host handshake and expose a safe error.
    const failed = attachPlayerBridge(document.createElement("video"));
    failed.error();
    return failed.dispose;
  }, [error]);
  useEffect(() => {
    const abort = new AbortController();
    try {
      options.current = readOptions();
      const id = location.pathname.split("/")[2];
      if (!id) throw new Error("The video ID is missing. Request a new link.");
      void fetch(
        `/playback/${encodeURIComponent(decodeURIComponent(id))}?${options.current.tokens}`,
        {
          signal: abort.signal,
          credentials: "omit",
          cache: "no-store",
          referrerPolicy: options.current.tokens.has("embed-context")
            ? "origin"
            : "no-referrer",
        },
      )
        .then(async (response) => {
          if (!response.ok)
            throw new Error(
              response.status === 401 || response.status === 403
                ? "The link has expired or you do not have access. Request a new link."
                : response.status === 404
                  ? "This video is no longer available. Check the link with the person who shared it."
                  : "We could not open this video. Check the link and try again.",
            );
          return response.json() as Promise<Playback>;
        })
        .then((data) => {
          if (!abort.signal.aborted) setDescriptor(data);
        })
        .catch((cause) => {
          if (!abort.signal.aborted)
            setError(
              cause instanceof Error
                ? cause.message
                : "We could not open the video. Try again.",
            );
        });
    } catch (cause) {
      setError((cause as Error).message);
    }
    return () => abort.abort();
  }, []);
  const mediaReady = useCallback((video: HTMLVideoElement | null) => {
    cleanup.current?.();
    cleanup.current = undefined;
    if (!video || !options.current) return;
    const settings = options.current;
    video.muted = settings.muted;
    video.loop = settings.loop;
    video.autoplay = settings.autoplay;
    const start = () => {
      if (settings.startTime > 0)
        video.currentTime = Math.min(
          settings.startTime,
          Math.max(0, video.duration - 0.1),
        );
    };
    video.addEventListener("loadedmetadata", start, { once: true });
    bridge.current = attachPlayerBridge(video);
    cleanup.current = () => {
      video.removeEventListener("loadedmetadata", start);
      bridge.current?.dispose();
      bridge.current = undefined;
    };
  }, []);
  if (error)
    return (
      <section className="embed-status" role="alert">
        <h1>Could not open the video</h1>
        <p>{error}</p>
        <button type="button" onClick={() => location.reload()}>
          Retry
        </button>
      </section>
    );
  if (!descriptor)
    return (
      <p className="embed-status" role="status">
        Loading video…
      </p>
    );
  return (
    <VideoPlayer
      descriptor={descriptor}
      onMediaReady={mediaReady}
      onPlaybackError={reportError}
      layout="fill"
    />
  );
}
createRoot(document.getElementById("root")!).render(<Embed />);
