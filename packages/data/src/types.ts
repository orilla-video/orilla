export const DATA_LIMITS = {
  batchEvents: 300,
  payloadBytes: 512_000,
  viewEvents: 10_000,
  scalarString: 512,
  idString: 128,
  counterMs: 86_400_000,
  playbackRanges: 2048,
  playbackRangeBytes: 65536,
  viewPlaybackRangeBytes: 8 * 1024 * 1024,
  subviewSegments: 20_000,
} as const;

export const ID_FIELDS = [
  "video_id",
  "video_asset_id",
  "video_playback_id",
  "player_instance_id",
  "viewer_user_id",
  "session_id",
] as const;
export const TEXT_FIELDS = [
  "video_cdn",
  "video_title",
  "video_series",
  "video_stream_type",
  "player_name",
  "player_version",
  "player_software_name",
  "player_software_version",
  "mux_embed",
  "mux_embed_version",
  "viewer_device_category",
  "viewer_device_name",
  "viewer_os_family",
  "viewer_os_version",
  "viewer_browser_name",
  "viewer_browser_version",
  "viewer_connection_type",
  "player_error_message",
  "player_error_severity",
  "video_source_codec",
  "video_source_rendition_name",
  "player_playback_mode",
] as const;
export const TIME_FIELDS = [
  "view_playing_time_ms_cumulative",
  "view_content_playback_time",
  "view_watch_time",
  "view_time_to_first_frame",
  "view_rebuffer_duration",
  "view_seek_duration",
  "player_playhead_time",
  "video_source_duration",
] as const;
export const COUNT_FIELDS = [
  "view_rebuffer_count",
  "view_seek_count",
  "player_sequence_number",
] as const;
export const DIMENSION_FIELDS = [
  "video_source_width",
  "video_source_height",
  "player_width",
  "player_height",
] as const;
export const BOOL_FIELDS = [
  "player_is_paused",
  "player_error_business_exception",
  "video_source_is_live",
] as const;
export const EXTRA_NUMBER_FIELDS = [
  "view_start",
  "video_source_bitrate",
  "player_playback_rate",
  "video_source_fps",
] as const;

export type NumberField =
  | (typeof TIME_FIELDS)[number]
  | (typeof COUNT_FIELDS)[number]
  | (typeof DIMENSION_FIELDS)[number]
  | (typeof EXTRA_NUMBER_FIELDS)[number];
export type TextField =
  | (typeof TEXT_FIELDS)[number]
  | (typeof ID_FIELDS)[number];
export type MuxEvent = {
  event: string;
  view_id: string;
  view_sequence_number: number;
  viewer_time: number;
  player_error_code?: string | number | null;
  video_playback_range?: string | null;
} & Partial<Record<TextField, string | null>> &
  Partial<Record<NumberField, number | null>> &
  Partial<Record<(typeof BOOL_FIELDS)[number], boolean | null>>;

export interface MuxPacket {
  collectionKey: string;
  transmittedAt: number;
  events: MuxEvent[];
}

/** The server replaces viewer_user_id with an environment-bound hash before persistence. */
export interface DataRecord {
  event: MuxEvent;
  occurredAt: number;
  receivedAt: number;
  selectedSchemaVersion?: number;
}

export type ViewState =
  | "preplay"
  | "startup"
  | "playing"
  | "paused"
  | "seeking"
  | "buffering"
  | "failed"
  | "ended"
  | "unknown";
export interface MonitorPoint {
  version: 2;
  startupFailure: boolean | null;
  playbackFailure: boolean | null;
  sequence: number;
  occurredAt: number;
  state: ViewState;
  attempted: boolean;
  firstFrame: boolean | null;
  firstFrameAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  bufferStartedAt: number | null;
  playingTimeMs: number | null;
  watchTimeMs: number | null;
  rebufferTimeMs: number | null;
  bitrateBps: number | null;
  knownPlayingTimeMs: number;
  bitrateTimeProduct: number;
  lastFailure: Pick<ViewError, "occurredAt" | "phase"> | null;
}
export interface ViewError {
  sequence: number;
  occurredAt: number;
  code: string | null;
  message: string | null;
  severity: string;
  businessException: boolean;
  operational: boolean | null;
  phase: "startup" | "playback" | "unknown";
}
export interface ViewProjection {
  viewId: string;
  videoId: string | null;
  viewerId: string | null;
  attributes: Partial<Record<TextField, string | null>>;
  cdnTrace?: string[] | null;
  cdnTraceComplete?: boolean;
  firstOccurredAt: number;
  lastOccurredAt: number;
  lastReceivedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  attempted: boolean;
  firstFrame: boolean | null;
  state: ViewState;
  bufferStartedAt: number | null;
  playingTimeMs: number | null;
  contentPlaybackTimeMs: number | null;
  watchTimeMs: number | null;
  startupTimeMs: number | null;
  rebufferTimeMs: number | null;
  rebufferCount: number | null;
  rebufferRatio: number | null;
  seekTimeMs: number | null;
  seekCount: number | null;
  hasFatalError: boolean | null;
  startupFailure: boolean | null;
  playbackFailure: boolean | null;
  errors: ViewError[];
  sequence: {
    first: number;
    last: number;
    received: number;
    missing: number;
    complete: boolean;
  };
  quality: {
    bitrateTimeProduct: number;
    knownPlayingTimeMs: number;
    weightedBitrateBps: number | null;
    coverage: number | null;
  };
  integrity: { counterRegressions: string[] };
}

export class DataInputError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_parameters";
  constructor(message = "Invalid analytics packet") {
    super(message);
    this.name = "DataInputError";
  }
}
