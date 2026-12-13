import type { Overview, VideoOption } from "./types";
import type { AnalyticsPeriod } from "./useAnalyticsFilters";

export function AnalyticsFilters({
  range,
  videoId,
  videos,
  initialVideo,
  moreVideos,
  videosLoading,
  loadMoreVideos,
  loading,
  data,
  clock,
  onFiltersChange,
  onRefresh,
}: {
  range: AnalyticsPeriod;
  videoId: string;
  videos: VideoOption[];
  initialVideo?: { id: string; title: string };
  moreVideos: boolean;
  videosLoading: boolean;
  loadMoreVideos: () => void;
  loading: boolean;
  data: Overview | null;
  clock: Intl.DateTimeFormat;
  onFiltersChange: (range: AnalyticsPeriod, videoId: string) => void;
  onRefresh: () => void;
}) {
  return (
    <div className="analytics-toolbar">
      <label>
        Period
        <select
          value={range}
          onChange={(e) => {
            onFiltersChange(e.target.value as AnalyticsPeriod, videoId);
          }}
        >
          <option value="24:hours">Last 24 hours</option>
          <option value="7:days">Last 7 days</option>
          <option value="30:days">Last 30 days</option>
        </select>
      </label>
      <label className="analytics-video-filter">
        Video
        <select
          value={videoId}
          onChange={(e) => {
            onFiltersChange(range, e.target.value);
          }}
        >
          <option value="">All videos</option>
          {videoId && !videos.some((video) => video.value === videoId) && (
            <option value={videoId}>
              {initialVideo?.id === videoId ? initialVideo.title : videoId}
            </option>
          )}
          {videos.map((video) => (
            <option key={video.value} value={video.value}>
              {video.display_value
                ? video.display_value + " · " + video.value
                : video.value}
            </option>
          ))}
        </select>
      </label>
      {moreVideos && (
        <button
          className="text-button"
          disabled={videosLoading}
          onClick={loadMoreVideos}
        >
          Show more videos
        </button>
      )}
      <button
        className="secondary"
        disabled={loading}
        onClick={() => {
          onRefresh();
        }}
      >
        Refresh analytics
      </button>
      {data && (
        <span className="analytics-updated">
          {loading ? "Refreshing…" : "Updated " + clock.format(data.updated)}
        </span>
      )}
    </div>
  );
}
