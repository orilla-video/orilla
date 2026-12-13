import { StrictMode, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  usePlaybackAnalytics,
  type AnalyticsOptions,
} from "../../../packages/player/src/analytics.js";

// Synthetic EventTargets test subscription ownership with the actual pinned core
// and collector. They are not a decoder or a native PiP implementation.
class Adapter extends EventTarget {
  error = null;
  videoRenditions = new EventTarget();
}
type Rendition = {
  width?: number;
  height?: number;
  bitrate?: number;
  frameRate?: number;
  codec?: string;
  name?: string;
};
const state = {
  adapter: new Adapter(),
  oldAdapter: undefined as Adapter | undefined,
  active: {
    width: 320,
    height: 180,
    bitrate: 300000,
    frameRate: 24,
    codec: "avc1.fixture",
  } as Rendition,
  media: null as HTMLVideoElement | null,
  oldMedia: null as HTMLVideoElement | null,
  options: undefined as AnalyticsOptions | undefined,
};
const harness = {
  configure: (_options: AnalyticsOptions) => {},
  mount: (_value: boolean) => {},
  begin: () => {},
  renewMedia: () => {},
  replaceAdapter: () => {},
  quality: (_active: Rendition, _event: "current" | "stale" | "none") => {},
  mode: (
    _owner: "own" | "other" | "none",
    _eventOwner: "own" | "other" = "own",
  ) => {},
  disposeMode: () => {},
};
(window as any).subviewHarness = harness;
function Session() {
  const [revision, setRevision] = useState(0),
    current = useRef<HTMLVideoElement | null>(null);
  const telemetry = usePlaybackAnalytics({
    options: state.options,
    playbackId: "synthetic-listeners",
    getMedia: () => current.current,
    getAdapter: () => state.adapter,
    getRestore: () => null,
    getActiveRendition: () => state.active,
  });
  harness.begin = () => {
    const media = state.media!;
    Object.defineProperty(media, "paused", {
      configurable: true,
      value: false,
    });
    media.dispatchEvent(new Event("play"));
    media.dispatchEvent(new Event("playing"));
  };
  harness.renewMedia = () => setRevision((r) => r + 1);
  harness.replaceAdapter = () => {
    state.oldAdapter = state.adapter;
    state.adapter = new Adapter();
    telemetry.setAdapter(state.adapter);
  };
  harness.quality = (active, event) => {
    state.active = active;
    if (state.media) {
      Object.defineProperties(state.media, {
        videoWidth: { configurable: true, value: active.width ?? 0 },
        videoHeight: { configurable: true, value: active.height ?? 0 },
      });
    }
    if (event !== "none")
      (event === "current"
        ? state.adapter
        : state.oldAdapter
      )?.videoRenditions.dispatchEvent(new Event("activechange"));
  };
  harness.mode = (owner, eventOwner = "own") => {
    const other = document.getElementById("other-listener-video")!;
    Object.defineProperty(document, "pictureInPictureElement", {
      configurable: true,
      value: owner === "own" ? state.media : owner === "other" ? other : null,
    });
    (eventOwner === "own" ? state.media : other)?.dispatchEvent(
      new Event(
        owner === "none" ? "leavepictureinpicture" : "enterpictureinpicture",
      ),
    );
  };
  harness.disposeMode = () => {
    delete (document as any).pictureInPictureElement;
    state.oldMedia?.dispatchEvent(new Event("resize"));
    state.oldAdapter?.videoRenditions.dispatchEvent(new Event("activechange"));
  };
  return (
    <>
      <video
        key={revision}
        ref={(node) => {
          if (current.current) state.oldMedia = current.current;
          current.current = node;
          state.media = node;
          if (node)
            Object.defineProperties(node, {
              readyState: { configurable: true, value: 4 },
              videoWidth: { configurable: true, value: state.active.width },
              videoHeight: { configurable: true, value: state.active.height },
            });
          telemetry.setMedia(node);
        }}
      />
      <video id="other-listener-video" />
    </>
  );
}
function Fixture() {
  const [options, setOptions] = useState<AnalyticsOptions>(),
    [mounted, setMounted] = useState(true);
  state.options = options;
  harness.configure = setOptions;
  harness.mount = setMounted;
  return options && mounted ? <Session /> : null;
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Fixture />
  </StrictMode>,
);
