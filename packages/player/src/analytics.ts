import { useCallback, useLayoutEffect, useRef } from "react";
// @ts-expect-error mux-embed5.18.2 has no TypeScript declarations.
import mux from "mux-embed";

export interface AnalyticsOptions {
  collectionKey: string;
  collectionDomain: string;
  videoId?: string;
  /** Owned asset identity, independent of customer video grouping. */
  assetId?: string;
  videoTitle?: string;
  /** Optional opaque identity. The collector hashes it separately for each environment. */
  viewerId?: string;
}
type MediaState = Record<string, string | number | boolean | null | undefined>;
type Sample = { name: string; data: MediaState; playhead: number };
type MuxCore = {
  init: (id: string, options: Record<string, unknown>) => void;
  emit: (id: string, event: string, data?: MediaState) => void;
};
type Restore = { time: number; paused: boolean; rate: number } | null;
type PlaybackAdapter = EventTarget & {
  readonly error: { code: number } | null;
  readonly videoRenditions?: EventTarget;
};
type Context = {
  options: AnalyticsOptions | undefined;
  playbackId: string;
  getMedia: () => HTMLVideoElement | null;
  getAdapter: () => PlaybackAdapter | null;
  getRestore: () => Restore;
  getActiveRendition: () => {
    width?: number;
    height?: number;
    bitrate?: number;
    frameRate?: number;
    codec?: string;
    /** Only the verified manifest NAME, never a rendition ID or URL. */
    name?: string;
  } | null;
};
let nextSession = 0,
  anonymousViewer: string | undefined;
function viewerId() {
  return (anonymousViewer ??=
    "page-" +
    (globalThis.crypto?.randomUUID?.() ??
      Math.random().toString(36).slice(2) + Date.now().toString(36)));
}
function cleanURL(value: string): string | undefined {
  try {
    const url = new URL(value, location.href);
    return ["http:", "https:"].includes(url.protocol)
      ? url.origin + url.pathname
      : undefined;
  } catch {
    return undefined;
  }
}
function valid(options: AnalyticsOptions | undefined) {
  if (
    !options ||
    !options.collectionKey ||
    options.collectionKey.length > 128 ||
    !/^[a-z0-9.-]+(?::\d+)?$/i.test(options.collectionDomain)
  )
    return false;
  try {
    return Boolean(new URL("https://" + options.collectionDomain).hostname);
  } catch {
    return false;
  }
}

class AnalyticsSession {
  readonly id = "orilla-view-" + ++nextSession;
  disposed = false;
  #core: MuxCore | undefined;
  #video: HTMLVideoElement | null = null;
  #adapter: PlaybackAdapter | null = null;
  #renditions: EventTarget | undefined;
  #qualityRevision = 0;
  #quality: MediaState = {
    video_source_width: null,
    video_source_height: null,
    video_source_bitrate: null,
    video_source_fps: null,
    video_source_codec: null,
    video_source_rendition_name: null,
  };
  #mode = "standard";
  #sample: Sample | undefined;
  #lastPlayhead = 0;
  #lastState: MediaState = { player_is_paused: true };
  #ready = false;
  #hasPlaying = false;
  #failed = false;
  #ignoreSeek = false;
  #ignorePlay = false;
  #restoring = false;
  constructor(readonly context: () => Context) {}
  #state(): MediaState {
    if (this.#sample) return this.#sample.data;
    const context = this.context(),
      media = context.getMedia(),
      restore = context.getRestore();
    if (restore || this.#restoring || !media)
      return {
        ...this.#lastState,
        player_is_paused: restore?.paused ?? this.#lastState.player_is_paused,
      };
    const state: MediaState = {
      player_is_paused: media.paused,
      player_width: media.clientWidth,
      player_height: media.clientHeight,
      player_playback_rate: media.playbackRate,
      ...this.#quality,
      player_playback_mode: this.#mode,
      video_source_duration: Number.isFinite(media.duration)
        ? Math.round(media.duration * 1000)
        : null,
      video_source_url: cleanURL(media.currentSrc || media.src),
    };
    this.#lastState = state;
    return state;
  }
  #bindRenditions() {
    const next = this.#adapter?.videoRenditions;
    if (next === this.#renditions) return;
    this.#renditions?.removeEventListener("activechange", this.#qualityEvent);
    this.#renditions = next;
    next?.addEventListener("activechange", this.#qualityEvent);
  }
  #qualityEvent = (event: Event) => {
    if (event.currentTarget === this.#renditions) this.#queueQuality();
  };
  #adapterEvent = (event: Event) => {
    if (event.currentTarget !== this.#adapter) return;
    this.#bindRenditions();
    this.#queueQuality();
  };
  #queueQuality() {
    const revision = ++this.#qualityRevision;
    // The adapter and the store update in the same task. Sample after their
    // listeners, before a later heartbeat can observe an unsignalled change.
    queueMicrotask(() => {
      if (revision !== this.#qualityRevision || this.disposed || !this.#video)
        return;
      this.#bindRenditions();
      const context = this.context(),
        media = this.#video;
      if (this.#restoring || context.getRestore()) return;
      const width = media.videoWidth || null,
        height = media.videoHeight || null;
      const active = context.getActiveRendition();
      const matches =
        active && active.width === width && active.height === height;
      // A requested/adapter transition can precede the next decoded dimensions.
      // Keep the previous tuple while those previous frames are still showing.
      if (
        active &&
        !matches &&
        this.#quality.video_source_width === width &&
        this.#quality.video_source_height === height
      )
        return;
      const positive = (value: number | undefined, max: number) =>
        typeof value === "number" &&
        Number.isFinite(value) &&
        value > 0 &&
        value <= max
          ? value
          : null;
      const text = (value: string | undefined) =>
        typeof value === "string" && value.length > 0 && value.length <= 512
          ? value
          : null;
      const next: MediaState = {
        video_source_width: width,
        video_source_height: height,
        video_source_bitrate: matches
          ? positive(active.bitrate, 10000000000)
          : null,
        video_source_fps: matches ? positive(active.frameRate, 1000) : null,
        video_source_codec: matches ? text(active.codec) : null,
        video_source_rendition_name: matches ? text(active.name) : null,
      };
      if (Object.keys(next).every((key) => next[key] === this.#quality[key]))
        return;
      this.#quality = next;
      this.#emit("renditionchange", next);
    });
  }
  #modeEvent = (event: Event) => {
    const media = this.#video;
    if (
      !media ||
      this.disposed ||
      (event.currentTarget !== media &&
        event.currentTarget !== media.ownerDocument)
    )
      return;
    this.#syncMode();
  };
  #syncMode() {
    const media = this.#video;
    if (!media) return;
    const doc = media.ownerDocument;
    const mode =
      doc.pictureInPictureElement === media
        ? "pip"
        : doc.fullscreenElement?.contains(media)
          ? "fullscreen"
          : "standard";
    if (mode === this.#mode) return;
    this.#mode = mode;
    this.#emit("playbackmodechange", { player_playback_mode: mode });
  }
  #playhead(): number {
    if (this.#sample) return this.#sample.playhead;
    const context = this.context(),
      media = context.getMedia(),
      restore = context.getRestore();
    if (restore) return Math.round(restore.time * 1000);
    if (media && !this.#restoring && media.readyState >= 1)
      this.#lastPlayhead = Math.round(media.currentTime * 1000);
    return this.#lastPlayhead;
  }
  #emit(name: string, extra: MediaState = {}) {
    if (this.disposed) return;
    const sample = {
      name,
      data: { ...this.#state(), ...extra, viewer_time: Date.now() },
      playhead: this.#playhead(),
    };
    if (!this.#core) return;
    this.#send(sample);
  }
  #send(sample: Sample) {
    this.#sample = sample;
    if (sample.name === "playing") this.#hasPlaying = true;
    try {
      this.#core?.emit(this.id, sample.name, sample.data);
    } catch {
      /* Telemetry never blocks media. */
    } finally {
      this.#sample = undefined;
    }
  }
  start() {
    const context = this.context();
    if (
      !valid(context.options) ||
      navigator.doNotTrack === "1" ||
      (window as unknown as { doNotTrack?: string }).doNotTrack === "1"
    )
      return;
    try {
      if (this.disposed || this.#core) return;
      const options = this.context().options!;
      const core = mux as MuxCore;
      core.init(this.id, {
        beaconCollectionDomain: options.collectionDomain,
        disableCookies: true,
        respectDoNotTrack: true,
        getPlayheadTime: () => this.#playhead(),
        getStateData: () => this.#state(),
        data: {
          env_key: options.collectionKey,
          video_id: options.videoId ?? context.playbackId,
          video_asset_id: options.assetId,
          video_playback_id: context.playbackId,
          video_title: options.videoTitle,
          viewer_user_id: options.viewerId ?? viewerId(),
          player_name: "Orilla Player",
          player_version: "0.1.0",
          page_url: cleanURL(location.href) ?? "",
        },
      });
      this.#core = core;
      const media = this.context().getMedia();
      if (media && media.readyState >= 1) {
        this.#ready = true;
        this.#emit("playerready");
      }
      if (media && !media.paused) {
        this.#emit("play");
        if (media.readyState >= 3) this.#emit("playing");
      }
    } catch {
      /* Telemetry must not interrupt playback or select a Mux host. */
    }
  }
  #event = (event: Event) => {
    if (event.target !== this.#video || this.disposed) return;
    const name = event.type;
    if (name === "loadedmetadata" || name === "resize") {
      this.#bindRenditions();
      this.#queueQuality();
    }
    if (name === "resize") return;
    if (name === "loadedmetadata") {
      if (!this.#ready) {
        this.#ready = true;
        this.#emit("playerready");
      }
      return;
    }
    if (name === "seeking" || name === "seeked") {
      if (this.#ignoreSeek || this.#restoring || this.context().getRestore()) {
        if (name === "seeked") this.#ignoreSeek = false;
        return;
      }
    }
    if (name === "play" || name === "playing") {
      if (name === "playing") this.#failed = false;
      if (this.#ignorePlay) {
        if (name === "playing") {
          this.#ignorePlay = false;
          this.#restoring = false;
          if (this.#hasPlaying) return;
        } else return;
      }
    }
    if (this.#restoring || this.context().getRestore()) return;
    this.#emit(name);
  };
  readonly events = [
    "loadedmetadata",
    "play",
    "playing",
    "pause",
    "ended",
    "timeupdate",
    "seeking",
    "seeked",
    "waiting",
    "ratechange",
    "resize",
  ] as const;
  setMedia(video: HTMLVideoElement | null) {
    if (this.#video === video) return;
    if (this.#video) {
      for (const name of this.events)
        this.#video.removeEventListener(name, this.#event);
      this.#video.removeEventListener("enterpictureinpicture", this.#modeEvent);
      this.#video.removeEventListener("leavepictureinpicture", this.#modeEvent);
      this.#video.ownerDocument.removeEventListener(
        "fullscreenchange",
        this.#modeEvent,
      );
    }
    this.#qualityRevision++;
    this.#video = video;
    if (video) {
      const restore = this.context().getRestore();
      if (restore) {
        this.#restoring = true;
        this.#ignoreSeek = restore.time > 0;
        this.#ignorePlay = !restore.paused;
      }
      for (const name of this.events) video.addEventListener(name, this.#event);
      video.addEventListener("enterpictureinpicture", this.#modeEvent);
      video.addEventListener("leavepictureinpicture", this.#modeEvent);
      video.ownerDocument.addEventListener("fullscreenchange", this.#modeEvent);
      this.#syncMode();
      this.#queueQuality();
      if (video.readyState >= 1 && !this.#ready) {
        this.#ready = true;
        this.#emit("playerready");
      }
    }
  }
  restored() {
    this.#restoring = false;
    this.#queueQuality();
    this.#syncMode();
  }
  setAdapter(adapter: PlaybackAdapter | null) {
    if (adapter === this.#adapter) return;
    this.#adapter?.removeEventListener("sourcechange", this.#adapterEvent);
    this.#adapter?.removeEventListener("loadstart", this.#adapterEvent);
    this.#adapter = adapter;
    adapter?.addEventListener("sourcechange", this.#adapterEvent);
    adapter?.addEventListener("loadstart", this.#adapterEvent);
    this.#bindRenditions();
    this.#queueQuality();
  }
  error() {
    if (this.disposed || this.#failed) return;
    this.#failed = true;
    this.#emit("error", {
      player_error_code:
        this.#adapter?.error?.code ?? this.#video?.error?.code ?? 4,
      player_error_message: "Media playback failed",
      player_error_severity: "fatal",
    });
  }
  dispose() {
    this.setMedia(null);
    this.setAdapter(null);
    this.disposed = true;
    try {
      this.#core?.emit(this.id, "destroy");
    } catch {}
    this.#core = undefined;
  }
}

export function usePlaybackAnalytics(context: Context) {
  const latest = useRef(context);
  latest.current = context;
  const session = useRef<AnalyticsSession | null>(null);
  const sessionScope = useRef<string | undefined>(undefined);
  const pendingDispose = useRef<{
    active: AnalyticsSession;
    cancel: () => void;
  } | null>(null);
  if (!session.current && valid(context.options))
    session.current = new AnalyticsSession(() => latest.current);
  const key = context.options?.collectionKey,
    domain = context.options?.collectionDomain,
    assetId = context.options?.assetId,
    playbackId = context.playbackId,
    videoId = context.options?.videoId ?? context.playbackId;
  const scope = JSON.stringify([key, domain, videoId, assetId, playbackId]);
  useLayoutEffect(() => {
    if (!valid(latest.current.options)) return;
    // StrictMode can replay effects after an already-ready player initialized.
    // Reuse that logical session instead of initializing the core a second time.
    const pending = pendingDispose.current;
    if (pending) {
      pending.cancel();
      if (sessionScope.current !== scope) pending.active.dispose();
      pendingDispose.current = null;
    }
    let active = session.current;
    if (
      !active ||
      active.disposed ||
      (sessionScope.current !== undefined && sessionScope.current !== scope)
    ) {
      active?.dispose();
      active = session.current = new AnalyticsSession(() => latest.current);
    }
    sessionScope.current = scope;
    active.setMedia(latest.current.getMedia());
    active.setAdapter(latest.current.getAdapter());
    queueMicrotask(() => active!.start());
    return () => {
      active!.setMedia(null);
      active!.setAdapter(null);
      let cancelled = false;
      const cleanup = {
        active: active!,
        cancel: () => {
          cancelled = true;
        },
      };
      pendingDispose.current = cleanup;
      queueMicrotask(() => {
        if (!cancelled) active!.dispose();
        if (pendingDispose.current === cleanup) pendingDispose.current = null;
      });
    };
  }, [scope]);
  const setMedia = useCallback(
    (media: HTMLVideoElement | null) => session.current?.setMedia(media),
    [],
  );
  const setAdapter = useCallback(
    (adapter: PlaybackAdapter | null) => session.current?.setAdapter(adapter),
    [],
  );
  const error = useCallback(() => session.current?.error(), []);
  const restored = useCallback(() => session.current?.restored(), []);
  return { setMedia, setAdapter, error, restored };
}
