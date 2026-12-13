import type { usePlaybackDetail } from "./usePlaybackDetail";
import { eventName, measured } from "./formatters";

export function PlaybackDetail({
  playback,
  clock,
  eventClock,
}: {
  playback: ReturnType<typeof usePlaybackDetail>;
  clock: Intl.DateTimeFormat;
  eventClock: Intl.DateTimeFormat;
}) {
  const { detail, detailError, shownEvents } = playback;
  return (
    <section
      className="admin-section analytics-detail"
      aria-labelledby="analytics-detail-title"
    >
      <div className="analytics-section-heading">
        <h2
          id="analytics-detail-title"
          tabIndex={-1}
          ref={playback.detailHeading}
        >
          Playback details
        </h2>
        <button className="text-button" onClick={playback.closeDetail}>
          Close playback
        </button>
      </div>
      {detailError ? (
        <div role="alert" className="error">
          <span>{detailError}</span>
          <button className="text-button" onClick={playback.retry}>
            Retry details
          </button>
        </div>
      ) : !detail ? (
        <p role="status">Loading playback…</p>
      ) : (
        <>
          <h3>{detail.video_title || "Untitled"}</h3>
          <p className="analytics-help">
            {detail.view_start
              ? clock.format(Date.parse(detail.view_start))
              : "Startup unavailable"}{" "}
            ·{" "}
            {measured(
              detail.view_playing_time === null
                ? null
                : Number(detail.view_playing_time),
              "ms",
            )}{" "}
            played
          </p>
          <h3>Playback events</h3>
          <ol className="analytics-timeline">
            {detail.events.slice(0, shownEvents).map((event, i) => (
              <li key={i}>
                <time>{eventClock.format(new Date(event.event_time))}</time>
                <span>{eventName(event.name)}</span>
                <span>
                  {event.playback_time === null
                    ? "—"
                    : measured(event.playback_time, "ms")}
                </span>
                {event.name === "error" && (
                  <strong className="error">
                    {String(
                      event.details.player_error_message ?? "Playback error",
                    )}
                  </strong>
                )}
              </li>
            ))}
          </ol>
          {detail.events.length > shownEvents && (
            <button className="secondary" onClick={playback.showMore}>
              Show more events
            </button>
          )}
        </>
      )}
    </section>
  );
}
