import { createRoot, type Root } from "react-dom/client";
import { VideoPlayer, type Playback } from "./VideoPlayer.js";
import css from "./player.css?inline";

const mediaEvents = [
  "loadedmetadata",
  "play",
  "pause",
  "ended",
  "timeupdate",
  "volumechange",
  "ratechange",
  "seeking",
  "seeked",
  "error",
] as const;
/** A browser-only element. Import the React entry for SSR applications. */
export class OrillaPlayerElement extends HTMLElement {
  static observedAttributes = [
    "src",
    "poster",
    "storyboard",
    "playback-id",
    "expires-at",
    "analytics-disabled",
  ];
  #root: Root | undefined;
  #mount: HTMLDivElement;
  #descriptor: Playback | undefined;
  #video: HTMLVideoElement | null = null;
  constructor() {
    super();
    const shadow = this.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = ":host{display:block;min-width:0}" + css;
    this.#mount = document.createElement("div");
    shadow.append(style, this.#mount);
  }
  connectedCallback() {
    // Upgrade properties assigned before the module registered the element.
    if (Object.prototype.hasOwnProperty.call(this, "descriptor")) {
      const value = this.descriptor;
      delete (this as unknown as { descriptor?: Playback }).descriptor;
      this.descriptor = value;
    }
    if (Object.prototype.hasOwnProperty.call(this, "analyticsDisabled")) {
      const value = this.analyticsDisabled;
      delete (this as unknown as { analyticsDisabled?: boolean })
        .analyticsDisabled;
      this.analyticsDisabled = value;
    }
    this.#root ??= createRoot(this.#mount);
    this.#render();
  }
  disconnectedCallback() {
    queueMicrotask(() => {
      if (!this.isConnected) {
        this.#root?.unmount();
        this.#root = undefined;
      }
    });
  }
  attributeChangedCallback() {
    this.#render();
  }
  get descriptor() {
    return this.#descriptor;
  }
  set descriptor(value: Playback | undefined) {
    this.#descriptor = value ? structuredClone(value) : undefined;
    this.#render();
  }
  get analyticsDisabled() {
    return this.hasAttribute("analytics-disabled");
  }
  set analyticsDisabled(value: boolean) {
    this.toggleAttribute("analytics-disabled", Boolean(value));
  }
  get currentTime() {
    return this.#video?.currentTime ?? 0;
  }
  set currentTime(value: number) {
    if (this.#video && Number.isFinite(value) && value >= 0)
      this.#video.currentTime = value;
  }
  get duration() {
    return this.#video?.duration ?? NaN;
  }
  get paused() {
    return this.#video?.paused ?? true;
  }
  get muted() {
    return this.#video?.muted ?? false;
  }
  set muted(value: boolean) {
    if (this.#video) this.#video.muted = Boolean(value);
  }
  get volume() {
    return this.#video?.volume ?? 1;
  }
  set volume(value: number) {
    if (this.#video && Number.isFinite(value) && value >= 0 && value <= 1)
      this.#video.volume = value;
  }
  get playbackRate() {
    return this.#video?.playbackRate ?? 1;
  }
  set playbackRate(value: number) {
    if (this.#video && Number.isFinite(value) && value > 0) {
      this.#video.defaultPlaybackRate = value;
      this.#video.playbackRate = value;
    }
  }
  play() {
    return (
      this.#video?.play() ??
      Promise.reject(
        new DOMException("The player is not ready yet.", "InvalidStateError"),
      )
    );
  }
  pause() {
    this.#video?.pause();
  }
  #errorReported = false;
  #reportError = () => {
    if (this.#errorReported) return;
    this.#errorReported = true;
    this.dispatchEvent(new Event("error"));
  };
  #forward = (event: Event) => {
    if (event.type === "error") {
      this.#reportError();
      return;
    }
    if (event.type === "loadedmetadata") this.#errorReported = false;
    this.dispatchEvent(new Event(event.type));
  };
  #mediaReady = (video: HTMLVideoElement | null) => {
    if (this.#video)
      for (const type of mediaEvents)
        this.#video.removeEventListener(type, this.#forward);
    this.#video = video;
    if (video) this.#errorReported = false;
    if (video)
      for (const type of mediaEvents)
        video.addEventListener(type, this.#forward);
  };
  #renew = async () => {
    this.dispatchEvent(
      new CustomEvent("orilla-renew-request", {
        bubbles: true,
        composed: true,
      }),
    );
    return false;
  };
  #render() {
    if (!this.#root) return;
    const src = this.getAttribute("src");
    const descriptor =
      this.#descriptor ??
      (src
        ? {
            url: src,
            playbackId: this.getAttribute("playback-id") ?? src,
            posterUrl: this.getAttribute("poster") ?? undefined,
            storyboardUrl: this.getAttribute("storyboard") ?? undefined,
            expiresAt: this.getAttribute("expires-at") ?? undefined,
          }
        : undefined);
    this.#root.render(
      descriptor ? (
        <VideoPlayer
          descriptor={descriptor}
          analytics={this.analyticsDisabled ? false : undefined}
          renew={this.#renew}
          onMediaReady={this.#mediaReady}
          onPlaybackError={this.#reportError}
        />
      ) : (
        <p role="status">Select a video to play.</p>
      ),
    );
  }
}
if (!customElements.get("orilla-player"))
  customElements.define("orilla-player", OrillaPlayerElement);
declare global {
  interface HTMLElementTagNameMap {
    "orilla-player": OrillaPlayerElement;
  }
}
