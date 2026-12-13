import "./player.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  VideoPlayer as Player,
  NeutralVideoSkin,
  usePlayer,
} from "@videojs/react/video";
import { I18nProvider } from "@videojs/react/i18n";
import { HlsJsVideo } from "@videojs/react/media/hlsjs-video";
import type { HlsJsAdapter } from "@videojs/hlsjs-video";
import { usePreviewImage } from "./image-client.js";
import { useStoryboard } from "./useStoryboard.js";
import { usePlaybackAnalytics, type AnalyticsOptions } from "./analytics.js";
export type { AnalyticsOptions } from "./analytics.js";
export type Playback = {
  analytics?: AnalyticsOptions;
  embedUrl?: string;
  url: string;
  clip?: { start: number; end: number };
  posterUrl?: string;
  fallbackPosterUrl?: string;
  storyboardUrl?: string;
  expiresAt?: string;
  playbackId: string;
  audioTracks?: Array<{
    id: string;
    name: string;
    language_code?: string;
    primary: boolean;
  }>;
  textTracks?: Array<{
    id: string;
    name: string;
    language_code: string;
    text_type: "subtitles" | "chapters";
    url: string;
  }>;
};
export type PlayerProps = {
  analytics?: false | AnalyticsOptions;
  descriptor: Playback;
  layout?: "inline" | "fill";
  renew?: () => Promise<boolean>;
  onTimeChange?: (time: number) => void;
  onPlaybackError?: () => void;
  onMediaReady?: (video: HTMLVideoElement | null) => void;
};

const noRenew = async () => false;
type Snapshot = {
  time: number;
  paused: boolean;
  volume: number;
  muted: boolean;
  rate: number;
  quality?: { width?: number; height?: number; bitrate?: number };
  audio?: { id?: string; label: string; language: string; kind?: string };
  subtitle?: { id?: string; label: string; language: string; kind: string };
};
export function VideoPlayer(props: PlayerProps) {
  // A different asset owns a new lifecycle; credentials for the same asset do not.
  return (
    <Player key={props.descriptor.playbackId}>
      <I18nProvider locale="en">
        <MediaPlayer {...props} />
      </I18nProvider>
    </Player>
  );
}
function MediaPlayer({
  descriptor,
  layout = "inline",
  renew = noRenew,
  onTimeChange,
  onMediaReady,
  onPlaybackError,
  analytics,
}: PlayerProps) {
  const store = usePlayer();
  const mediaError = usePlayer((s) => s.error);
  const chapterCues = usePlayer((s) => s.chaptersCues);
  const video = useRef<HTMLVideoElement>(null);
  const tracksKey = JSON.stringify({
    text: descriptor.textTracks ?? [],
    audio: descriptor.audioTracks ?? [],
  });
  const [source, setSource] = useState({
    url: descriptor.url,
    tracksKey,
    version: 0,
  });
  const previousDescriptor = useRef(descriptor);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const poster = usePreviewImage(descriptor.posterUrl, retry);
  const storyboard = useStoryboard(descriptor.storyboardUrl, retry);
  const previewLoading =
    poster.loading ||
    Boolean(descriptor.storyboardUrl && !storyboard.src && !storyboard.error);
  const previewError = storyboard.error || poster.error;
  const retryControl = useRef<HTMLButtonElement | null>(null);
  const retryControlRef = useCallback((element: HTMLButtonElement | null) => {
    const previous = retryControl.current;
    // Restore focus only when this disappearing control still owns it.
    if (
      !element &&
      previous &&
      previous.ownerDocument.activeElement === previous
    )
      video.current?.focus();
    retryControl.current = element;
  }, []);
  const pending = useRef<Snapshot | null>(null);
  const adapter = useRef<HlsJsAdapter | null>(null);
  const applicationError = useRef<() => void>(() => {}),
    failedRevision = useRef<number | null>(null);
  const adapterError = useCallback((event: Event) => {
    if (event.currentTarget === adapter.current) applicationError.current();
  }, []);
  const telemetry = usePlaybackAnalytics({
    options:
      analytics === false ? undefined : (analytics ?? descriptor.analytics),
    playbackId: descriptor.playbackId,
    getMedia: () => video.current,
    getAdapter: () => adapter.current,
    getRestore: () => pending.current,
    getActiveRendition: () => {
      const active = store.state.activeVideoRendition;
      if (!active) return null;
      const level = /^\d+$/.test(active.id)
        ? adapter.current?.engine?.levels[Number(active.id)]
        : undefined;
      const matches =
        level &&
        level.width === active.width &&
        level.height === active.height &&
        level.bitrate === active.bitrate &&
        level.videoCodec === active.codec;
      return {
        ...active,
        frameRate: active.frameRate ?? (matches ? level.frameRate : undefined),
        name: matches ? level.attrs.NAME : undefined,
      };
    },
  });
  const adapterReady = useCallback(
    (media: HlsJsAdapter | null) => {
      adapter.current?.removeEventListener("error", adapterError);
      adapter.current = media;
      telemetry.setAdapter(media);
      media?.addEventListener("error", adapterError);
    },
    [telemetry.setAdapter, adapterError],
  );
  const revision = useRef(0);
  const recovering = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      revision.current++;
    };
  }, []);
  const ready = useCallback(
    (element: HTMLVideoElement | null) => {
      video.current = element;
      telemetry.setMedia(element);
      onMediaReady?.(element);
    },
    [onMediaReady, telemetry.setMedia],
  );
  useLayoutEffect(() => {
    if (source.url === descriptor.url && source.tracksKey === tracksKey) return;
    const element = video.current!;
    const quality = store.state.videoRenditionList.find((r) => r.selected);
    const audio = store.state.audioTrackList.find((t) => t.enabled);
    const subtitle = store.state.textTrackList.find(
      (t) =>
        (t.kind === "subtitles" || t.kind === "captions") &&
        t.mode === "showing",
    );
    pending.current =
      pending.current && element.readyState < 1
        ? pending.current
        : {
            time: element.currentTime,
            paused: element.paused,
            volume: element.volume,
            muted: element.muted,
            rate: element.playbackRate,
            audio: audio
              ? {
                  id: previousDescriptor.current.audioTracks?.find(
                    (t) =>
                      t.name === audio.label &&
                      (t.language_code ?? "") === audio.language &&
                      t.primary === (audio.kind === "main"),
                  )?.id,
                  label: audio.label,
                  language: audio.language,
                  kind: audio.kind,
                }
              : undefined,
            quality: quality
              ? {
                  width: quality.width,
                  height: quality.height,
                  bitrate: quality.bitrate,
                }
              : undefined,
            subtitle: subtitle
              ? {
                  id: previousDescriptor.current.textTracks?.find(
                    (t) =>
                      t.text_type === "subtitles" &&
                      t.name === subtitle.label &&
                      t.language_code === subtitle.language,
                  )?.id,
                  label: subtitle.label,
                  language: subtitle.language,
                  kind: subtitle.kind,
                }
              : undefined,
          };
    revision.current++;
    previousDescriptor.current = descriptor;
    recovering.current = false;
    setError("");
    setSource({ url: descriptor.url, tracksKey, version: revision.current });
  }, [descriptor, tracksKey, source, store]);
  async function loaded() {
    const previous = pending.current,
      element = video.current;
    if (!previous || !element) return;
    pending.current = null;
    const current = revision.current;
    element.currentTime = Math.min(
      previous.time,
      Math.max(0, element.duration - 0.1),
    );
    element.volume = previous.volume;
    element.muted = previous.muted;
    element.playbackRate = previous.rate;
    const quality = store.state.videoRenditionList.find(
      (r) =>
        r.width === previous.quality?.width &&
        r.height === previous.quality?.height &&
        r.bitrate === previous.quality?.bitrate,
    );
    store.selectVideoRendition(quality?.id ?? "auto");
    const authoredAudio = descriptor.audioTracks?.find(
      (t) => t.id === previous.audio?.id,
    );
    const wantedAudio = authoredAudio
      ? {
          label: authoredAudio.name,
          language: authoredAudio.language_code ?? "",
          kind: authoredAudio.primary ? "main" : "alternative",
        }
      : previous.audio?.id && descriptor.audioTracks
        ? undefined
        : previous.audio;
    const candidates = wantedAudio
      ? store.state.audioTrackList.filter(
          (t) =>
            t.language === wantedAudio.language && t.kind === wantedAudio.kind,
        )
      : [];
    const audio =
      candidates.find((t) => t.label === wantedAudio?.label) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    if (audio) store.selectAudioTrack(audio.id);
    const authored = descriptor.textTracks?.find(
      (t) => t.id === previous.subtitle?.id,
    );
    const subtitle = store.state.textTrackList.find(
      (t) =>
        t.kind === previous.subtitle?.kind &&
        t.label === (authored?.name ?? previous.subtitle?.label) &&
        t.language === (authored?.language_code ?? previous.subtitle?.language),
    );
    store.selectSubtitlesTrack(subtitle?.id ?? null);
    if (!previous.paused)
      try {
        await element.play();
      } catch {
        if (mounted.current && revision.current === current)
          setError("Press play to continue the video.");
      }
    telemetry.restored();
  }
  const renewalEpoch = useRef(0);
  const recover = useCallback(async () => {
    if (!mounted.current || recovering.current) return;
    recovering.current = true;
    const current = revision.current,
      request = ++renewalEpoch.current;
    const active = () =>
      mounted.current &&
      revision.current === current &&
      renewalEpoch.current === request;
    setError("The playback link has expired. Renewing it…");
    try {
      const renewed = await renew();
      if (active() && !renewed)
        setError(
          "The playback link has expired. Request a new link to continue.",
        );
    } catch {
      if (active())
        setError("We could not renew the playback link. Try again.");
    }
  }, [renew]);
  const expires = descriptor.expiresAt
    ? Date.parse(descriptor.expiresAt)
    : Infinity;
  const threshold = expires - (renew === noRenew ? 0 : 15000);
  const reportFailure = useCallback(() => {
    if (!mounted.current || failedRevision.current === revision.current) return;
    failedRevision.current = revision.current;
    telemetry.error();
    onPlaybackError?.();
    store.dismissError();
    if (Date.now() >= threshold) void recover();
    else setError("We could not play the video. Renew the link and try again.");
  }, [telemetry.error, onPlaybackError, store, threshold, recover]);
  applicationError.current = reportFailure;
  useEffect(() => {
    const element = video.current!;
    const playing = () => {
      if (Date.now() >= threshold) void recover();
    };
    element.addEventListener("play", playing);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (!Number.isFinite(threshold)) return;
      timer = setTimeout(
        () => {
          if (Date.now() < threshold) {
            arm();
            return;
          }
          if (!element.paused) void recover();
        },
        Math.min(2147483647, Math.max(0, threshold - Date.now())),
      );
    };
    arm();
    return () => {
      clearTimeout(timer);
      element.removeEventListener("play", playing);
    };
  }, [source, threshold, recover]);
  useEffect(() => {
    if (!mediaError || !store.state.error) return;
    // Adapter callbacks can precede the store's error update; dismiss that later update too.
    store.dismissError();
    reportFailure();
  }, [mediaError, store, reportFailure]);
  useEffect(() => {
    if (
      descriptor.expiresAt &&
      Date.parse(descriptor.expiresAt) > Date.now() + 15000
    ) {
      renewalEpoch.current++;
      recovering.current = false;
      setError("");
    }
  }, [descriptor.expiresAt]);
  const chapters =
    descriptor.textTracks?.filter((t) => t.text_type === "chapters") ?? [];
  return (
    <div
      className="orilla-player"
      data-layout={layout}
      onFocusCapture={(event) => {
        const item = event.target;
        if (
          !(item instanceof HTMLElement) ||
          !item.matches('[role="menuitem"],[role="menuitemradio"]')
        )
          return;
        const menu = item.closest<HTMLElement>(
          ".media-menu-content[data-submenu]",
        );
        if (!menu || !menu.clientHeight) return;
        // The skin focuses with preventScroll. Reveal the item only inside its
        // menu; account for the popup's opening scale without scrolling the page.
        const bounds = menu.getBoundingClientRect();
        const scale = bounds.height / menu.offsetHeight;
        if (!(scale > 0)) return;
        const top =
          (item.getBoundingClientRect().top - bounds.top) / scale -
          menu.clientTop +
          menu.scrollTop;
        const bottom = top + item.offsetHeight;
        if (top < menu.scrollTop + 4) menu.scrollTop = top - 4;
        else if (bottom > menu.scrollTop + menu.clientHeight - 4)
          menu.scrollTop = bottom - menu.clientHeight + 4;
      }}
    >
      <NeutralVideoSkin
        className="orilla-skin"
        renderThumbnail={
          <img alt="" referrerPolicy="origin" crossOrigin="anonymous" />
        }
      >
        <HlsJsVideo
          key={source.version}
          ref={ready}
          mediaRef={adapterReady}
          onError={(event) => {
            if (event.currentTarget === video.current)
              applicationError.current();
          }}
          onPlaying={(event) => {
            if (event.currentTarget === video.current) {
              failedRevision.current = null;
              setError("");
            }
          }}
          src={source.url}
          onTimeUpdate={(event) =>
            onTimeChange?.(event.currentTarget.currentTime)
          }
          poster={poster.src ?? descriptor.fallbackPosterUrl}
          playsInline
          preload="metadata"
          crossOrigin="anonymous"
          tabIndex={-1}
          aria-label="Video player"
          onLoadedMetadata={() => {
            void loaded();
          }}
        >
          {chapters.map((t) => (
            <track
              key={t.id + ":" + t.url}
              src={t.url}
              kind="chapters"
              label={t.name}
              srcLang={t.language_code}
              default
            />
          ))}
          {storyboard.src && (
            <track
              key={storyboard.src}
              kind="metadata"
              label="thumbnails"
              src={storyboard.src}
              default
            />
          )}
        </HlsJsVideo>
        {chapters.length > 0 && (
          <details
            className="orilla-chapters"
            data-interactive
            onKeyDownCapture={(event) => {
              // The skin's native hotkeys run before React's bubble handlers.
              // Keep native disclosure/select keys scoped to this control.
              if (event.key === "Escape") {
                if (!event.currentTarget.open) return;
                event.preventDefault();
                event.currentTarget.open = false;
                event.currentTarget.querySelector("summary")?.focus();
              }
              event.stopPropagation();
            }}
          >
            <summary>Chapters</summary>
            <label>
              Go to chapter
              <select
                aria-label="Go to chapter"
                defaultValue=""
                onChange={(event) => {
                  if (event.target.value === "") return;
                  const cue = chapterCues[Number(event.target.value)];
                  if (cue && video.current)
                    video.current.currentTime = cue.startTime;
                }}
              >
                <option value="">Select a chapter</option>
                {chapterCues.map((cue, i) => (
                  <option key={i} value={i}>
                    {cue.text.replace(/<[^>]*>/g, "")}
                  </option>
                ))}
              </select>
            </label>
          </details>
        )}
        {error && (
          <p className="player-error" role="status">
            {error}
          </p>
        )}
      </NeutralVideoSkin>
      {(previewError || (retry > 0 && previewLoading)) && (
        <div
          className="player-preview-error"
          role="status"
          aria-busy={previewLoading}
        >
          <span>{previewLoading ? "Loading images…" : previewError}</span>
          <button
            ref={retryControlRef}
            type="button"
            aria-disabled={previewLoading || undefined}
            onClick={() => {
              if (!previewLoading) setRetry((n) => n + 1);
            }}
          >
            Retry images
          </button>
        </div>
      )}
    </div>
  );
}
