import { useCallback, useEffect, useRef, useState } from "react";
import type { AnalyticsPanelQueries } from "../../../../../packages/data/src/dashboard-panel-queries";
import {
  engagementVideoPath,
  type EngagementHeatmapResponse,
  type EngagementHotspot,
} from "../../../../../packages/sdk/src/data-engagement";
import { engagementHotspots } from "../../../../../packages/data/src/engagement-summary";
import { api } from "../../shared/api/asset-client";
import { VideoPlayer, type Playback } from "../library/VideoPlayer";

const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }),
  percent = new Intl.NumberFormat("en-US", {
    style: "percent",
    maximumFractionDigits: 1,
  });
function clock(ms: number) {
  const seconds = Math.floor(ms / 1000),
    minutes = Math.floor(seconds / 60),
    fraction = ms % 1000 ? "." + String(ms % 1000).padStart(3, "0") : "";
  return (
    (minutes >= 60
      ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`
      : `${minutes}:${String(seconds % 60).padStart(2, "0")}`) + fraction
  );
}
function failure(error: unknown) {
  const value = error as { status?: number; code?: string };
  if (value.code === "duration_conflict")
    return "This identifier groups videos with different durations. Select another video or period.";
  if (value.status === 413)
    return "There is too much data for this map. Choose a shorter period.";
  if (value.status === 403 || value.status === 401)
    return "You do not have access to this map. Check the environment or sign in again.";
  return "Could not load the map. Try again.";
}

export function DataEngagement({
  environmentId,
  videoId,
  timeframe,
  query,
  onQueryChange,
}: {
  environmentId: string;
  videoId: string | null;
  timeframe: readonly string[];
  query: AnalyticsPanelQueries["engagement"];
  onQueryChange: (value: AnalyticsPanelQueries["engagement"]) => void;
}) {
  const credential = "session:" + environmentId,
    identity = JSON.stringify(timeframe),
    scope = JSON.stringify([environmentId, videoId, identity]);
  const [attempt, setAttempt] = useState(0),
    [loading, setLoading] = useState(false),
    [error, setError] = useState("");
  const [result, setResult] = useState<{
      scope: string;
      data: EngagementHeatmapResponse;
    } | null>(null),
    [asset, setAsset] = useState<{
      scope: string;
      id: string;
      title: string;
    } | null>(null);
  const { measure, direction } = query;
  const [page, setPage] = useState(1),
    [momentLimit, setMomentLimit] = useState(5);
  const [preview, setPreview] = useState<{
      scope: string;
      key: string;
      descriptor: Playback;
      assetId: string;
      title: string;
      start: number;
    } | null>(null),
    [opening, setOpening] = useState(false),
    [actionError, setActionError] = useState("");
  const action = useRef<AbortController | null>(null),
    inflight = useRef(false),
    trigger = useRef<HTMLElement | null>(null),
    heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    setMomentLimit(5);
  }, [direction]);
  useEffect(() => {
    setPreview(null);
    setActionError("");
    setOpening(false);
    setPage(1);
    return () => action.current?.abort();
  }, [scope]);
  useEffect(() => {
    const controller = new AbortController(),
      signal = controller.signal;
    setError("");
    setResult((current) => (current?.scope === scope ? current : null));
    setAsset(null);
    if (!videoId) {
      setLoading(false);
      return () => controller.abort();
    }
    const query = new URLSearchParams();
    for (const value of JSON.parse(identity) as string[])
      query.append("timeframe[]", value);
    inflight.current = true;
    setLoading(true);
    const target = engagementVideoPath(videoId);
    if (target.lookup) query.set("orilla_video_id", target.lookup);
    api<EngagementHeatmapResponse>(
      credential,
      `/v1/data/engagement/videos/${target.pathId}/heatmap?${query}`,
      { signal },
    )
      .then((data) => {
        if (signal.aborted) return;
        if (data.orilla?.algorithm !== "orilla.playback-ranges.v1")
          throw new Error("Unknown engagement format.");
        setResult({ scope, data });
        setPage((value) =>
          Math.min(
            value,
            Math.max(1, Math.ceil(data.data.heatmap.length / 25)),
          ),
        );
      })
      .catch((e) => {
        if (!signal.aborted) {
          setResult(null);
          setError(failure(e));
        }
      })
      .finally(() => {
        if (!signal.aborted) {
          inflight.current = false;
          setLoading(false);
        }
      });
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        videoId,
      )
    )
      void api<{ id: string; status: string; title: string }>(
        credential,
        "/v1/assets/" + videoId,
        { signal },
      )
        .then((value) => {
          if (!signal.aborted && value.status === "ready")
            setAsset({ scope, id: value.id, title: value.title });
        })
        .catch(() => {});
    return () => controller.abort();
  }, [credential, videoId, identity, scope, attempt]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!inflight.current) setAttempt((value) => value + 1);
    }, 30000);
    return () => clearInterval(timer);
  }, []);
  const data = result?.scope === scope ? result.data : null,
    available = asset?.scope === scope ? asset : null,
    activePreview = preview?.scope === scope ? preview : null;
  const duration = data?.orilla.duration_ms ?? 0,
    values =
      measure === "intensity"
        ? (data?.data.heatmap ?? [])
        : (data?.orilla.retention ?? []),
    maximum = Math.max(measure === "retention" ? 1 : 1, ...values);
  const moments =
    data && duration
      ? engagementHotspots(
          data.data.heatmap,
          duration,
          data.orilla.eligible_views,
          direction,
        )
      : [];
  const range = (index: number) => [
    Math.floor((index * duration) / values.length),
    Math.floor(((index + 1) * duration) / values.length),
  ];
  const format = (value: number) =>
    measure === "retention"
      ? percent.format(value)
      : number.format(value) + " passes";
  async function openMoment(moment: EngagementHotspot, element: HTMLElement) {
    if (!available) return;
    action.current?.abort();
    const controller = new AbortController();
    action.current = controller;
    trigger.current = element;
    setOpening(true);
    setActionError("");
    try {
      const descriptor = await api<Playback>(
        credential,
        `/v1/assets/${available.id}/playback`,
        { method: "POST", signal: controller.signal },
      );
      if (!controller.signal.aborted)
        setPreview({
          scope,
          key: crypto.randomUUID(),
          descriptor,
          assetId: available.id,
          title: available.title,
          start: moment.start_ms,
        });
    } catch {
      if (!controller.signal.aborted)
        setActionError(
          "Could not open this video. Refresh the map and try again.",
        );
    } finally {
      if (!controller.signal.aborted) setOpening(false);
    }
  }
  function closePreview() {
    action.current?.abort();
    setOpening(false);
    setPreview(null);
    queueMicrotask(() => {
      if (trigger.current?.isConnected) trigger.current.focus();
      else heading.current?.focus();
    });
  }
  return (
    <section
      id="analytics-engagement"
      className="analytics-section data-engagement"
      aria-labelledby="data-engagement-title"
    >
      <div className="analytics-section-heading">
        <h2 id="data-engagement-title" tabIndex={-1} ref={heading}>
          Engagement map
        </h2>
        <button
          className="secondary"
          disabled={!videoId || loading}
          onClick={() => setAttempt((value) => value + 1)}
        >
          Refresh map
        </button>
      </div>
      <p className="analytics-help">
        Explore which parts are watched, replayed, or skipped. The map uses the
        selected video and period.
      </p>
      {!videoId && <p>Select a video to view its engagement map.</p>}
      {videoId && loading && <p role="status">Loading map…</p>}
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          <button
            className="text-button"
            disabled={loading}
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry map
          </button>
        </p>
      )}
      {data?.orilla.status === "no_views" && (
        <p>
          There are no completed views for this video in the selected period.
        </p>
      )}
      {data?.orilla.status === "coverage_unavailable" && (
        <p>
          There are no usable playback ranges. Older views or views without this
          data are not shown as zero reach.
        </p>
      )}
      {data?.orilla.status === "ready" && (
        <>
          <p className="engagement-coverage">
            {data.orilla.excluded_views > 0 && (
              <strong>Partial coverage. </strong>
            )}
            {number.format(data.orilla.eligible_views)} of{" "}
            {number.format(data.orilla.selected_views)} views with usable data.
            Only completed views are counted.
          </p>
          <div className="engagement-toolbar">
            <label>
              Map measurement
              <select
                value={measure}
                onChange={(event) =>
                  onQueryChange({
                    ...query,
                    measure: event.target.value as typeof measure,
                  })
                }
              >
                <option value="intensity">Intensity (includes replays)</option>
                <option value="retention">
                  Reach (without repeated segments)
                </option>
              </select>
            </label>
            <p className="analytics-help">
              {measure === "intensity"
                ? "One pass means watching the segment once. Replays can exceed one pass."
                : "Average percentage of the segment watched per view, without counting replays twice."}
            </p>
          </div>
          <figure className="engagement-plot">
            <div className="engagement-scale">
              <span>
                {measure === "intensity" ? "Passes per view" : "Reach per view"}
              </span>
              <span>Scale maximum: {format(maximum)}</span>
            </div>
            <svg
              viewBox="0 0 1000 180"
              preserveAspectRatio="none"
              role="img"
              aria-label={
                measure === "intensity"
                  ? "Intensity by video segment"
                  : "Reach by video segment"
              }
            >
              <desc>
                Segment values are available in the table below the map.
                Segments without watch time have a value of zero.
              </desc>
              <line x1="0" x2="1000" y1="179" y2="179" />
              {values.map((value, index) => {
                const [start, end] = range(index);
                return (
                  <rect
                    key={index}
                    x={(index * 1000) / values.length}
                    y={180 - (value / maximum) * 176}
                    width={1000 / values.length}
                    height={(value / maximum) * 176}
                  >
                    <title>
                      {clock(start)} to {clock(end)}: {format(value)}
                    </title>
                  </rect>
                );
              })}
            </svg>
            <figcaption>
              <span>0:00</span>
              <span>{clock(duration)}</span>
            </figcaption>
          </figure>
          {values.every((value) => value === 0) && (
            <p>The available data does not record watched segments.</p>
          )}
          <details className="analytics-chart-values">
            <summary>View segment values</summary>
            <div
              className="analytics-table-wrap"
              tabIndex={0}
              aria-label="Scroll map values"
            >
              <table className="analytics-table engagement-values-table">
                <caption className="sr-only">Map values by segment</caption>
                <thead>
                  <tr>
                    <th>From</th>
                    <th>To</th>
                    <th>Intensity</th>
                    <th>Reach</th>
                  </tr>
                </thead>
                <tbody>
                  {data.data.heatmap
                    .slice((page - 1) * 25, page * 25)
                    .map((value, index) => {
                      const actual = (page - 1) * 25 + index,
                        [start, end] = range(actual);
                      return (
                        <tr key={actual}>
                          <td>{clock(start)}</td>
                          <td>{clock(end)}</td>
                          <td>{number.format(value)} passes</td>
                          <td>
                            {percent.format(data.orilla.retention[actual])}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
            {values.length > 25 && (
              <div className="analytics-pagination">
                <button
                  className="secondary"
                  disabled={page <= 1}
                  onClick={() => setPage((value) => value - 1)}
                >
                  Previous values page
                </button>
                <span>
                  Page {page} of {Math.ceil(values.length / 25)}
                </span>
                <button
                  className="secondary"
                  disabled={page * 25 >= values.length}
                  onClick={() => setPage((value) => value + 1)}
                >
                  Next values page
                </button>
              </div>
            )}
          </details>
          <div className="engagement-toolbar">
            <h3>Highlights</h3>
            <label>
              Show highlights
              <select
                value={direction}
                onChange={(event) => {
                  onQueryChange({
                    ...query,
                    direction: event.target.value as "asc" | "desc",
                  });
                  setMomentLimit(5);
                }}
              >
                <option value="desc">Most watched</option>
                <option value="asc">Least watched</option>
              </select>
            </label>
          </div>
          <p className="analytics-help">
            Compares segment intensity for this video. Requires at least five
            views with data; a flat curve produces no highlights.
          </p>
          {moments.length === 0 ? (
            <p>There are no highlights for this data.</p>
          ) : (
            <>
              <div
                className="analytics-table-wrap"
                tabIndex={0}
                aria-label="Scroll video highlights"
              >
                <table className="analytics-table engagement-moments-table">
                  <caption className="sr-only">
                    {direction === "desc"
                      ? "Most-watched moments"
                      : "Least-watched moments"}
                  </caption>
                  <thead>
                    <tr>
                      <th>From</th>
                      <th>To</th>
                      <th>Relative intensity</th>
                      {available && <th>Play</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {moments.slice(0, momentLimit).map((moment) => (
                      <tr key={moment.start_ms}>
                        <td>{clock(moment.start_ms)}</td>
                        <td>{clock(moment.end_ms)}</td>
                        <td>{percent.format(moment.score)}</td>
                        {available && (
                          <td>
                            <button
                              className="text-button"
                              disabled={opening}
                              onClick={(event) =>
                                void openMoment(moment, event.currentTarget)
                              }
                            >
                              Watch from {clock(moment.start_ms)}
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {moments.length > momentLimit && (
                <div className="analytics-pagination">
                  <span>
                    {momentLimit} of {moments.length} highlights
                  </span>
                  <button
                    className="secondary"
                    onClick={() => setMomentLimit((value) => value + 10)}
                  >
                    Show more highlights
                  </button>
                </div>
              )}
            </>
          )}
          {!available && (
            <p className="analytics-help">
              Highlights can be played here when the identifier matches an
              available video in your library.
            </p>
          )}
        </>
      )}
      {opening && <p role="status">Preparing preview…</p>}
      {actionError && (
        <p className="error" role="alert">
          {actionError}
        </p>
      )}
      {activePreview && (
        <MomentPreview
          key={activePreview.key}
          credential={credential}
          assetId={activePreview.assetId}
          title={activePreview.title}
          start={activePreview.start}
          initial={activePreview.descriptor}
          onClose={closePreview}
        />
      )}
    </section>
  );
}

function MomentPreview({
  credential,
  assetId,
  title,
  start,
  initial,
  onClose,
}: {
  credential: string;
  assetId: string;
  title: string;
  start: number;
  initial: Playback;
  onClose: () => void;
}) {
  const [descriptor, setDescriptor] = useState(initial),
    [media, setMedia] = useState<HTMLVideoElement | null>(null),
    [positioned, setPositioned] = useState(false);
  const started = useRef(false),
    lifetime = useRef<AbortController | null>(null),
    heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    heading.current?.focus();
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!media) return;
    const seek = () => {
      if (
        started.current ||
        media.readyState < 1 ||
        !Number.isFinite(media.duration)
      )
        return;
      try {
        media.pause();
        media.currentTime = Math.min(
          start / 1000,
          Math.max(0, media.duration - 0.01),
        );
        started.current = true;
        setPositioned(true);
      } catch {}
    };
    seek();
    for (const name of ["loadedmetadata", "durationchange", "loadeddata"])
      media.addEventListener(name, seek);
    return () => {
      for (const name of ["loadedmetadata", "durationchange", "loadeddata"])
        media.removeEventListener(name, seek);
    };
  }, [media, start]);
  const renew = useCallback(async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return false;
    try {
      const next = await api<Playback>(
        credential,
        `/v1/assets/${assetId}/playback`,
        { method: "POST", signal },
      );
      if (signal.aborted) return false;
      setDescriptor(next);
      return true;
    } catch {
      return false;
    }
  }, [credential, assetId]);
  return (
    <section
      className="engagement-preview"
      aria-labelledby="engagement-preview-title"
    >
      <div className="analytics-section-heading">
        <h3 id="engagement-preview-title" ref={heading} tabIndex={-1}>
          Highlight preview
        </h3>
        <button className="secondary" onClick={onClose}>
          Close preview
        </button>
      </div>
      <p>
        {title} · From {clock(start)}
      </p>
      {!positioned && <p role="status">Preparing highlight…</p>}
      <div className="engagement-player">
        <VideoPlayer
          descriptor={descriptor}
          analytics={false}
          renew={renew}
          onMediaReady={setMedia}
        />
      </div>
      <p className="analytics-help">This preview is not recorded as a view.</p>
    </section>
  );
}
