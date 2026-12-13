import { useCallback, useRef } from "react";
import { useSearchParams } from "react-router";
import type { AnalyticsPresetConfig } from "../../../../../packages/data/src/dashboard-presets";

export type AnalyticsPeriod = AnalyticsPresetConfig["range"];
export function analyticsPeriod(value: string | null): AnalyticsPeriod {
  return value === "7:days" || value === "30:days" ? value : "24:hours";
}

/** Read filters from navigation so Back/Forward never depends on a stale draft. */
export function useAnalyticsFilters(initialVideo?: {
  id: string;
  title: string;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const range = analyticsPeriod(searchParams.get("period"));
  const videoId = searchParams.get("video") ?? initialVideo?.id ?? "";
  // An incoming URL/library choice takes priority over asynchronously restored preferences.
  const explicitFilters = useRef(
    Boolean(
      initialVideo || searchParams.has("period") || searchParams.has("video"),
    ),
  ).current;
  const current = useRef({ searchParams, range, videoId });
  current.current = { searchParams, range, videoId };
  const setFilters = useCallback(
    (nextRange: AnalyticsPeriod, nextVideoId: string) => {
      const previous = current.current;
      if (previous.range === nextRange && previous.videoId === nextVideoId)
        return;
      const query = new URLSearchParams(previous.searchParams);
      query.set("period", nextRange);
      // Keep an explicit empty selection so a library-provided fallback can be cleared.
      query.set("video", nextVideoId);
      if (previous.videoId !== nextVideoId) query.delete("title");
      current.current = {
        searchParams: query,
        range: nextRange,
        videoId: nextVideoId,
      };
      // Presets change the two filters in one navigation; unrelated parameters survive.
      setSearchParams(query, { preventScrollReset: true });
    },
    [setSearchParams],
  );
  return { range, videoId, setFilters, explicitFilters };
}
