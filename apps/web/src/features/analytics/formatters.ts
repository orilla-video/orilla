import type { DataView } from "../../../../../packages/sdk/src/data";

export const count = new Intl.NumberFormat("en-US"),
  percent = new Intl.NumberFormat("en-US", {
    style: "percent",
    maximumFractionDigits: 1,
  });
export const measured = (
  value: number | null | undefined,
  unit: "count" | "ms" | "ratio" = "count",
) =>
  value == null
    ? "—"
    : unit === "ratio"
      ? percent.format(value)
      : unit === "ms"
        ? value < 1000
          ? count.format(Math.round(value)) + " ms"
          : count.format(Math.round(value / 100) / 10) + " s"
        : count.format(value);
export function viewResult(view: DataView) {
  if (view.video_startup_failure === true) return "Startup error";
  if (view.playback_failure === true) return "Playback error";
  if (view.has_fatal_error === true) return "Failure recorded";
  if (
    view.video_startup_failure === null ||
    view.playback_failure === null ||
    view.has_fatal_error === null
  )
    return "Incomplete data";
  return "No failure recorded";
}

export function eventName(name: string) {
  const names: Record<string, string> = {
    viewstart: "View started",
    play: "Playback requested",
    playing: "Playing",
    pause: "Paused",
    seeking: "Seeking",
    seeked: "Position updated",
    rebufferstart: "Buffering started",
    rebufferend: "Buffering ended",
    error: "Error",
    ended: "Video ended",
    viewend: "View ended",
    hb: "Update",
    renditionchange: "Quality changed",
    playerready: "Player ready",
    networkchange: "Connection changed",
    ratechange: "Playback speed changed",
    waiting: "Waiting for data",
    timeupdate: "Playback progress",
    playbackmodechange: "Playback mode",
  };
  return names[name] ?? name;
}
