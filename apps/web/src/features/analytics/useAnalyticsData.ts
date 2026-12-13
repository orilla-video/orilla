import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/asset-client";
import type {
  DataCollectionKey,
  DataEnvelope,
  DataError,
  DataOverall,
  DataView,
  MonitoringPoint,
} from "../../../../../packages/sdk/src/data";
import type { Overview, VideoOption } from "./types";

const metricIds = [
  "views",
  "unique_viewers",
  "playing_time",
  "video_startup_time",
  "rebuffer_percentage",
] as const;
export function useAnalyticsData(
  apiKey: string,
  range: string,
  videoId: string,
  page: number,
  errorId: number | null,
) {
  const [keys, setKeys] = useState<DataCollectionKey[] | null>(null);
  const [videos, setVideos] = useState<VideoOption[]>([]),
    [videoPage, setVideoPage] = useState(1),
    [moreVideos, setMoreVideos] = useState(false),
    [videosLoading, setVideosLoading] = useState(false),
    [videosError, setVideosError] = useState("");
  const [data, setData] = useState<Overview | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(false),
    [attempt, setAttempt] = useState(0);
  const [presence, setPresence] = useState<DataEnvelope<
      MonitoringPoint[]
    > | null>(null),
    [presenceError, setPresenceError] = useState("");
  const queryIdentity = useRef("");
  useEffect(() => {
    setVideoPage(1);
    setVideos([]);
  }, [apiKey, range]);
  useEffect(() => {
    const timer = setInterval(() => setAttempt((n) => n + 1), 30000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const controller = new AbortController(),
      signal = controller.signal;
    const identity = JSON.stringify([apiKey, range, page, errorId, videoId]);
    if (queryIdentity.current !== identity) {
      setData(null);
      queryIdentity.current = identity;
    }
    setLoading(true);
    setError("");
    const query = new URLSearchParams({ "timeframe[]": range });
    if (videoId) query.append("filters[]", "video_id:" + videoId);
    const get = <T>(path: string) =>
      api<T>(apiKey, "/v1/data/" + path, { signal });
    Promise.all([
      get<{ data: DataCollectionKey[] }>("collection-keys"),
      get<DataEnvelope<DataView[]>>(
        "video-views?" +
          query +
          "&limit=25&page=" +
          page +
          (errorId === null ? "" : "&error_id=" + errorId),
      ),
      get<DataEnvelope<DataError[]>>("errors?" + query),
      get<DataEnvelope<Array<[string, number | null, number]>>>(
        "metrics/views/timeseries?" +
          query +
          "&group_by=" +
          (range === "24:hours" ? "hour" : "day"),
      ),
      Promise.all(
        metricIds.map(
          async (id) =>
            [
              id,
              (
                await get<DataEnvelope<DataOverall>>(
                  "metrics/" + id + "/overall?" + query,
                )
              ).data,
            ] as const,
        ),
      ),
    ])
      .then(([keys, views, errors, series, metrics]) => {
        if (signal.aborted) return;
        setKeys(keys.data);
        setData({
          views,
          errors: errors.data,
          series: series.data,
          metrics: Object.fromEntries(metrics),
          updated: Date.now(),
        });
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message || "Could not load analytics.");
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [apiKey, range, page, errorId, videoId, attempt]);
  useEffect(() => {
    const controller = new AbortController();
    setVideosLoading(true);
    setVideosError("");
    const query = new URLSearchParams({
      "timeframe[]": range,
      limit: "100",
      page: String(videoPage),
    });
    api<
      DataEnvelope<
        Array<{ value: string | null; display_value?: string | null }>
      >
    >(apiKey, "/v1/data/dimensions/video_id?" + query, {
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        const options = result.data.filter(
          (row): row is VideoOption =>
            typeof row.value === "string" && row.value.length > 0,
        );
        setVideos((previous) =>
          videoPage === 1
            ? options
            : [
                ...new Map(
                  [...previous, ...options].map((row) => [row.value, row]),
                ).values(),
              ],
        );
        setMoreVideos(videoPage * 100 < (result.total_row_count ?? 0));
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setVideosError("Could not load the video list.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setVideosLoading(false);
      });
    return () => controller.abort();
  }, [apiKey, range, videoPage, attempt]);
  useEffect(() => {
    const controller = new AbortController();
    let running = false;
    setPresence(null);
    setPresenceError("");
    const load = async () => {
      if (running) return;
      running = true;
      try {
        const query = new URLSearchParams({
          timestamp: String(Math.floor(Date.now() / 1000 - 60)),
        });
        if (videoId) query.append("filters[]", "video_id:" + videoId);
        const result = await api<DataEnvelope<MonitoringPoint[]>>(
          apiKey,
          "/v1/data/monitoring/metrics/current-concurrent-viewers/timeseries?" +
            query,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setPresence(result);
          setPresenceError("");
        }
      } catch {
        if (!controller.signal.aborted)
          setPresenceError("Could not refresh presence.");
      } finally {
        running = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 10000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [apiKey, videoId, attempt]);

  return {
    keys,
    data,
    error,
    loading,
    presence,
    presenceError,
    videos,
    moreVideos,
    videosLoading,
    videosError,
    loadMoreVideos: () => setVideoPage((n) => n + 1),
    refresh: () => setAttempt((n) => n + 1),
  };
}
