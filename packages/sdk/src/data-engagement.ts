import type { DataRequest } from "./data.js";
import type { RequestOptions } from "./types.js";

export interface EngagementQuery {
  timeframe?:
    | readonly [number, number]
    | readonly [string]
    | readonly [string, string];
}
export interface EngagementHotspotQuery extends EngagementQuery {
  limit?: number;
  order_direction?: "asc" | "desc";
}
export interface EngagementIdentity {
  asset_id?: string | null;
  video_id?: string | null;
  playback_id?: string | null;
}
export interface EngagementHotspot {
  start_ms: number;
  end_ms: number;
  score: number;
}
export interface EngagementMeta {
  algorithm: "orilla.playback-ranges.v1";
  duration_ms: number | null;
  bucket_count: number;
  selected_views: number;
  eligible_views: number;
  excluded_views: number;
  status: "ready" | "no_views" | "coverage_unavailable";
  /** Per-view union coverage, distinct from heatmap intensity including replays. */
  retention: number[];
}
export interface EngagementHeatmapResponse {
  data: EngagementIdentity & { heatmap: number[] };
  timeframe: number[];
  total_row_count: number;
  orilla: EngagementMeta;
}
export interface EngagementHotspotsResponse {
  data: EngagementIdentity & { hotspots: EngagementHotspot[] };
  timeframe: number[];
  /** Count before the requested limit. */
  total_row_count: number;
  orilla: EngagementMeta;
}

function resourceId(kind: string, id: string) {
  const valid =
    typeof id === "string" &&
    (kind === "assets"
      ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        )
      : kind === "playback-ids"
        ? /^[a-zA-Z0-9_-]{1,128}$/.test(id)
        : Boolean(id.trim()) &&
          id.length <= 128 &&
          !/[\u0000-\u001f\u007f]/.test(id));
  if (!valid) throw new TypeError("Invalid engagement content ID.");
  return encodeURIComponent(id);
}
/** URL paths normalize literal dots; keep those IDs in an explicit owned query. */
export function engagementVideoPath(id: string) {
  return id === "." || id === ".."
    ? { pathId: "_", lookup: id }
    : { pathId: encodeURIComponent(id), lookup: undefined };
}
function query(input: EngagementHotspotQuery | undefined, hotspots: boolean) {
  if (
    input !== undefined &&
    (!input || typeof input !== "object" || Array.isArray(input))
  )
    throw new TypeError("Invalid engagement query.");
  const allowed = hotspots
    ? ["timeframe", "limit", "order_direction"]
    : ["timeframe"];
  if (Object.keys(input ?? {}).some((key) => !allowed.includes(key)))
    throw new TypeError("Unsupported engagement query option.");
  const result: Record<string, unknown> = {};
  if (input?.timeframe !== undefined) {
    const tf = input.timeframe;
    if (!Array.isArray(tf))
      throw new TypeError("Invalid engagement timeframe.");
    const duration =
      tf.length === 1 &&
      typeof tf[0] === "string" &&
      /^([1-9]\d*):(seconds|minutes|hours|days)$/.test(tf[0]);
    const bounds =
      tf.length === 2 &&
      tf.every((value) =>
        typeof value === "number"
          ? Number.isSafeInteger(value) && value >= 0
          : typeof value === "string" &&
            /^\d+$/.test(value) &&
            Number.isSafeInteger(Number(value)),
      ) &&
      Number(tf[0]) < Number(tf[1]);
    if (!duration && !bounds)
      throw new TypeError("Invalid engagement timeframe.");
    result["timeframe[]"] = tf;
  }
  if (input?.limit !== undefined) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000)
      throw new TypeError(
        "Engagement limit must be between one and one thousand.",
      );
    result.limit = input.limit;
  }
  if (input?.order_direction !== undefined) {
    if (input.order_direction !== "asc" && input.order_direction !== "desc")
      throw new TypeError("Invalid engagement order.");
    result.order_direction = input.order_direction;
  }
  return result;
}

export function createEngagementResources(request: DataRequest) {
  const target = (kind: "assets" | "videos" | "playback-ids") => {
    function read<T>(
      id: string,
      options: EngagementHotspotQuery | undefined,
      requestOptions: RequestOptions | undefined,
      hotspots: boolean,
    ) {
      const path = resourceId(kind, id),
        video = kind === "videos" ? engagementVideoPath(id) : undefined,
        params = query(options, hotspots);
      if (video?.lookup) params.orilla_video_id = video.lookup;
      return request<T>(
        "GET",
        `data/v1/engagement/${kind}/${video?.pathId ?? path}/${hotspots ? "hotspots" : "heatmap"}`,
        undefined,
        requestOptions,
        params,
        true,
      );
    }
    return {
      heatmap: (
        id: string,
        options?: EngagementQuery,
        requestOptions?: RequestOptions,
      ) => read<EngagementHeatmapResponse>(id, options, requestOptions, false),
      hotspots: (
        id: string,
        options?: EngagementHotspotQuery,
        requestOptions?: RequestOptions,
      ) => read<EngagementHotspotsResponse>(id, options, requestOptions, true),
    };
  };
  return {
    engagement: {
      assets: target("assets"),
      videos: target("videos"),
      playbackIds: target("playback-ids"),
    },
  };
}
