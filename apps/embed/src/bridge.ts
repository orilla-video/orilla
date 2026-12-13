// Player.js wire contract, independently implemented for the owned player.
// Only the actual embedding window can control it; no admin operations or URLs are accepted.
const methods = [
  "play",
  "pause",
  "getPaused",
  "mute",
  "unmute",
  "getMuted",
  "setVolume",
  "getVolume",
  "getDuration",
  "setCurrentTime",
  "getCurrentTime",
  "setLoop",
  "getLoop",
  "addEventListener",
  "removeEventListener",
];
const events = [
  "ready",
  "play",
  "pause",
  "ended",
  "timeupdate",
  "progress",
  "error",
];
export function attachPlayerBridge(video: HTMLVideoElement) {
  if (window.parent === window) return { dispose: () => {}, error: () => {} };
  let origin: string | undefined;
  try {
    if (document.referrer) origin = new URL(document.referrer).origin;
  } catch {
    /* No referrer: bind to the first valid parent message. */
  }
  const listeners = new Map<string, Set<string | null>>();
  let ready = false,
    disposed = false,
    playRequested = false;
  let pendingSeek: number | undefined;
  let lastError: { code: number; msg: string } | undefined;
  const send = (event: string, value?: unknown, listener?: string | null) =>
    window.parent.postMessage(
      JSON.stringify({
        context: "player.js",
        version: "0.0.11",
        event,
        ...(value === undefined ? {} : { value }),
        ...(listener == null ? {} : { listener }),
      }),
      origin ?? "*",
    );
  const emit = (event: string, value?: unknown) => {
    for (const listener of listeners.get(event) ?? [])
      send(event, value, listener);
  };
  const announce = () => {
    if (disposed) return;
    ready = true;
    const data = { src: location.href, events, methods };
    if (listeners.get("ready")?.size) emit("ready", data);
    else send("ready", data);
  };
  const play = () => {
    if (video.readyState < 1) {
      playRequested = true;
      return;
    }
    playRequested = false;
    void video
      .play()
      .catch(() =>
        emit("error", { code: 2, msg: "Playback could not start." }),
      );
  };
  const onMessage = (event: MessageEvent) => {
    if (
      event.source !== window.parent ||
      (origin !== undefined && event.origin !== origin) ||
      event.origin === "null"
    )
      return;
    let data: Record<string, unknown>;
    try {
      data =
        typeof event.data === "string" ? JSON.parse(event.data) : event.data;
    } catch {
      return;
    }
    if (
      !data ||
      typeof data !== "object" ||
      data.context !== "player.js" ||
      data.version !== "0.0.11" ||
      typeof data.method !== "string" ||
      !methods.includes(data.method)
    )
      return;
    if (
      data.listener !== undefined &&
      data.listener !== null &&
      (typeof data.listener !== "string" || data.listener.length > 128)
    )
      return;
    origin ??= event.origin;
    const listener = typeof data.listener === "string" ? data.listener : null;
    switch (data.method) {
      case "addEventListener":
      case "removeEventListener": {
        if (typeof data.value !== "string" || !events.includes(data.value))
          return;
        const subscriptions =
          listeners.get(data.value) ?? new Set<string | null>();
        if (data.method === "removeEventListener")
          subscriptions.delete(listener);
        else if (subscriptions.size < 128) subscriptions.add(listener);
        listeners.set(data.value, subscriptions);
        if (
          data.method === "addEventListener" &&
          data.value === "ready" &&
          ready
        )
          announce();
        if (
          data.method === "addEventListener" &&
          data.value === "error" &&
          lastError
        )
          send("error", lastError, listener);
        return;
      }
      case "play":
        play();
        return;
      case "pause":
        playRequested = false;
        video.pause();
        return;
      case "mute":
        video.muted = true;
        return;
      case "unmute":
        video.muted = false;
        return;
      case "setVolume":
        if (
          typeof data.value === "number" &&
          Number.isFinite(data.value) &&
          data.value >= 0 &&
          data.value <= 100
        )
          video.volume = data.value / 100;
        return;
      case "setCurrentTime":
        if (
          typeof data.value === "number" &&
          Number.isFinite(data.value) &&
          data.value >= 0
        ) {
          if (Number.isFinite(video.duration))
            video.currentTime = Math.min(data.value, video.duration);
          else pendingSeek = data.value;
        }
        return;
      case "setLoop":
        if (typeof data.value === "boolean") video.loop = data.value;
        return;
      case "getPaused":
        send(data.method, video.paused, listener);
        return;
      case "getMuted":
        send(data.method, video.muted, listener);
        return;
      case "getVolume":
        send(data.method, video.volume * 100, listener);
        return;
      case "getDuration":
        send(
          data.method,
          Number.isFinite(video.duration) ? video.duration : 0,
          listener,
        );
        return;
      case "getCurrentTime":
        send(data.method, video.currentTime, listener);
        return;
      case "getLoop":
        send(data.method, video.loop, listener);
        return;
    }
  };
  const error = () => {
    if (lastError) return;
    lastError = { code: video.error?.code ?? 2, msg: "Playback unavailable." };
    emit("error", lastError);
  };
  const callbacks: Record<string, () => void> = {
    loadedmetadata: () => {
      if (pendingSeek !== undefined) {
        video.currentTime = Math.min(pendingSeek, video.duration);
        pendingSeek = undefined;
      }
      if (playRequested) play();
    },
    playing: () => {
      lastError = undefined;
      emit("play");
    },
    pause: () => emit("pause"),
    ended: () => emit("ended"),
    timeupdate: () =>
      emit("timeupdate", {
        seconds: video.currentTime,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
      }),
    progress: () =>
      emit("progress", {
        percent:
          video.buffered.length && video.duration > 0
            ? Math.min(
                100,
                (video.buffered.end(video.buffered.length - 1) /
                  video.duration) *
                  100,
              )
            : 0,
      }),
    error,
  };
  window.addEventListener("message", onMessage);
  for (const [event, callback] of Object.entries(callbacks))
    video.addEventListener(event, callback);
  // Ready means the command bridge exists, even if media loading subsequently fails.
  queueMicrotask(announce);
  return {
    error,
    dispose: () => {
      disposed = true;
      window.removeEventListener("message", onMessage);
      for (const [event, callback] of Object.entries(callbacks))
        video.removeEventListener(event, callback);
      listeners.clear();
    },
  };
}
