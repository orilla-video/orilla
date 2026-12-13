import {
  COUNT_FIELDS,
  DATA_LIMITS,
  DataInputError,
  ID_FIELDS,
  TEXT_FIELDS,
  TIME_FIELDS,
  type DataRecord,
  type MuxEvent,
  type NumberField,
  type ViewError,
  type ViewProjection,
  type ViewState,
  type MonitorPoint,
} from "./types.js";
import { cdnName } from "./cdn.js";

const cumulative = new Set<string>([
  ...TIME_FIELDS.filter(
    (name) =>
      ![
        "player_playhead_time",
        "video_source_duration",
        "view_time_to_first_frame",
      ].includes(name),
  ),
  ...COUNT_FIELDS.filter((name) => name !== "player_sequence_number"),
]);
const impliedZero = new Set([
  "view_rebuffer_duration",
  "view_rebuffer_count",
  "view_seek_duration",
  "view_seek_count",
]);

/** Stable selected payload identity, independent of object property/alias order. */
export function eventIdentity(event: MuxEvent): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(event).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
}

/** Replay immutable selected events in SDK sequence order, never arrival order. */
export function projectView(
  records: DataRecord[],
  onPoint?: (point: MonitorPoint) => void,
): ViewProjection {
  if (!records.length || records.length > DATA_LIMITS.viewEvents)
    throw new DataInputError("Invalid view event count");
  const unique = new Map<number, { record: DataRecord; identity: string }>();
  const viewId = records[0].event.view_id;
  for (const record of records) {
    const { event } = record;
    if (
      event.view_id !== viewId ||
      !viewId ||
      !Number.isSafeInteger(event.view_sequence_number) ||
      event.view_sequence_number < 1 ||
      event.view_sequence_number > DATA_LIMITS.viewEvents ||
      !Number.isSafeInteger(record.occurredAt) ||
      record.occurredAt < 0 ||
      !Number.isSafeInteger(record.receivedAt) ||
      record.receivedAt < 0
    )
      throw new DataInputError("Invalid normalized view event");
    const identity = eventIdentity(event);
    const previous = unique.get(event.view_sequence_number);
    if (previous && identity !== previous.identity)
      throw new DataInputError("Conflicting view sequence");
    if (
      !previous ||
      record.receivedAt < previous.record.receivedAt ||
      (record.receivedAt === previous.record.receivedAt &&
        record.occurredAt < previous.record.occurredAt)
    )
      unique.set(event.view_sequence_number, { record, identity });
  }
  const ordered = [...unique.values()]
    .map((item) => item.record)
    .sort(
      (a, b) => a.event.view_sequence_number - b.event.view_sequence_number,
    );
  const first = ordered[0],
    last = ordered[ordered.length - 1];
  const complete = last.event.view_sequence_number === ordered.length;
  const attributes: ViewProjection["attributes"] = {};
  const cdnTrace: string[] = [];
  const values = new Map<string, number | null>();
  const updatedAtSequence = new Map<string, number>();
  const regressions = new Set<string>();
  const errors: ViewError[] = [];
  let previousSequence = 0,
    lastGap = 0,
    fullSnapshot = 0;
  let attempted = false,
    seenFrame = false;
  let paused: boolean | null = null;
  let state: ViewState = "preplay";
  let startedAt: number | null = null,
    endedAt: number | null = null;
  let bufferStartedAt: number | null = null;
  let previousPlaying: number | null = null,
    previousBitrate: number | null = null,
    highPlaying = 0;
  let knownPlayingTimeMs = 0,
    bitrateTimeProduct = 0;
  let firstObservedFrameAt: number | null = null,
    attemptAt: number | null = null;
  let lastFailure: ViewError | null = null;
  const points: MonitorPoint[] = [];

  for (const record of ordered) {
    const { event: data, occurredAt } = record;
    const cdn = cdnName(data.video_cdn);
    if (cdn !== null && cdnTrace.at(-1) !== cdn) cdnTrace.push(cdn);
    const sequence = data.view_sequence_number;
    const contiguous = sequence === previousSequence + 1;
    if (!contiguous) {
      lastGap = sequence;
      paused = null;
    }
    if (Object.hasOwn(data, "player_is_paused"))
      paused = data.player_is_paused ?? null;
    if (data.event === "viewstart" || data.event === "viewend")
      fullSnapshot = sequence;

    const playing = data.view_playing_time_ms_cumulative;
    // A bitrate change describes the NEXT interval; the previous bitrate covers this delta.
    if (
      contiguous &&
      typeof playing === "number" &&
      previousPlaying !== null &&
      previousPlaying >= highPlaying &&
      playing >= previousPlaying &&
      previousBitrate !== null &&
      previousBitrate > 0
    ) {
      const delta = playing - previousPlaying;
      knownPlayingTimeMs += delta;
      bitrateTimeProduct += delta * previousBitrate;
    }
    if (typeof playing === "number")
      highPlaying = Math.max(highPlaying, playing);
    previousPlaying = typeof playing === "number" ? playing : null;
    if (Object.hasOwn(data, "video_source_bitrate"))
      previousBitrate = data.video_source_bitrate ?? null;
    else if (!contiguous) previousBitrate = null;

    for (const name of [...TIME_FIELDS, ...COUNT_FIELDS]) {
      if (!Object.hasOwn(data, name)) continue;
      const value = data[name] ?? null;
      const prior = values.get(name);
      if (
        cumulative.has(name) &&
        typeof prior === "number" &&
        typeof value === "number" &&
        value < prior
      ) {
        regressions.add(name);
      } else values.set(name, value);
      updatedAtSequence.set(name, sequence);
    }
    for (const name of [...ID_FIELDS, ...TEXT_FIELDS]) {
      // Errors are event-local. Retaining them as ordinary deltas would turn warnings into later fatals.
      if (name.startsWith("player_error_")) continue;
      if (Object.hasOwn(data, name)) attributes[name] = data[name] ?? null;
    }
    if (typeof data.view_start === "number")
      startedAt = occurredAt - data.viewer_time + data.view_start;
    if (
      ["play", "viewstart", "playing"].includes(data.event) ||
      (typeof playing === "number" && playing > 0) ||
      typeof data.view_time_to_first_frame === "number"
    ) {
      attempted = true;
      attemptAt ??= occurredAt;
    }
    if (
      data.event === "playing" ||
      (typeof playing === "number" && playing > 0) ||
      typeof data.view_time_to_first_frame === "number"
    ) {
      if (data.event === "playing" && !seenFrame)
        firstObservedFrameAt = occurredAt;
      seenFrame = true;
    }

    let operational: boolean | null = false;
    if (data.event === "error") {
      // Public Data contract defaults uncategorized errors to fatal; warnings/business errors are excluded.
      const severity = data.player_error_severity ?? "fatal";
      const businessException = data.player_error_business_exception === true;
      operational =
        businessException || severity === "warning"
          ? false
          : severity === "fatal"
            ? true
            : null;
      errors.push({
        sequence,
        occurredAt,
        code:
          data.player_error_code == null
            ? null
            : String(data.player_error_code),
        message: data.player_error_message ?? null,
        severity,
        businessException,
        operational,
        phase: seenFrame ? "playback" : lastGap === 0 ? "startup" : "unknown",
      });
      if (operational === true) lastFailure = errors[errors.length - 1];
    }
    switch (data.event) {
      case "play":
      case "viewstart":
        state = seenFrame ? "playing" : "startup";
        if (data.event === "play") paused = false;
        bufferStartedAt = null;
        break;
      case "playing":
      case "rebufferend":
        state = "playing";
        paused = false;
        bufferStartedAt = null;
        break;
      case "pause":
        state = "paused";
        paused = true;
        bufferStartedAt = null;
        break;
      case "seeking":
        state = "seeking";
        bufferStartedAt = null;
        break;
      case "seeked":
        state =
          paused === true
            ? "paused"
            : paused === false
              ? seenFrame
                ? "playing"
                : "startup"
              : "unknown";
        break;
      case "rebufferstart":
        if (state !== "buffering") bufferStartedAt = occurredAt;
        state = "buffering";
        break;
      case "error":
        if (operational !== false) {
          state = "failed";
          bufferStartedAt = null;
        }
        break;
      case "ended":
      case "viewend":
        state = "ended";
        endedAt = occurredAt;
        bufferStartedAt = null;
        break;
      default:
        if (
          data.player_is_paused === true &&
          state !== "ended" &&
          state !== "failed"
        ) {
          state = "paused";
          bufferStartedAt = null;
        }
    }
    if (onPoint)
      points.push({
        sequence,
        occurredAt,
        state,
        attempted,
        firstFrame: seenFrame ? true : lastGap === 0 ? false : null,
        version: 2,
        firstFrameAt: firstObservedFrameAt,
        startedAt: startedAt ?? attemptAt,
        startupFailure: failure("startup", lastGap === 0),
        playbackFailure: failure("playback", lastGap === 0),
        endedAt,
        bufferStartedAt,
        playingTimeMs: metric("view_playing_time_ms_cumulative"),
        watchTimeMs: metric("view_watch_time"),
        rebufferTimeMs: metric("view_rebuffer_duration"),
        bitrateBps: previousBitrate,
        knownPlayingTimeMs,
        bitrateTimeProduct,
        // Strip descriptive fields before emitting the selected operational failure reference.
        lastFailure,
      });
    previousSequence = sequence;
  }

  // TTFF is SDK watch time, which excludes pause; it cannot reconstruct a wall-clock first frame.
  // A late missing event repairs ordering by replay, rather than rewriting earlier error phases.
  if (onPoint)
    for (const point of points) {
      // Persist the monitoring fields only, without error messages, codes or viewer identifiers.
      point.lastFailure = point.lastFailure
        ? {
            occurredAt: point.lastFailure.occurredAt,
            phase: point.lastFailure.phase,
          }
        : null;
      onPoint(point);
    }
  function failure(
    phase?: ViewError["phase"],
    sequenceComplete = complete,
  ): boolean | null {
    const uncertainErrors =
      !sequenceComplete || errors.some((error) => error.operational === null);
    const fatal = errors.filter((error) => error.operational === true);
    if (fatal.some((error) => phase === undefined || error.phase === phase))
      return true;
    if (
      uncertainErrors ||
      (phase !== undefined && fatal.some((error) => error.phase === "unknown"))
    )
      return null;
    return false;
  }
  function metric(name: NumberField): number | null {
    if (lastGap > (updatedAtSequence.get(name) ?? 0) && fullSnapshot < lastGap)
      return null;
    const value = values.get(name);
    if (value !== undefined) return value;
    if (impliedZero.has(name) && (lastGap === 0 || fullSnapshot >= lastGap))
      return 0;
    return null;
  }
  const playingTimeMs = metric("view_playing_time_ms_cumulative");
  const watchTimeMs = metric("view_watch_time");
  const rebufferTimeMs = metric("view_rebuffer_duration");
  return {
    viewId,
    videoId: attributes.video_id ?? null,
    viewerId: attributes.viewer_user_id ?? null,
    attributes,
    cdnTrace: cdnTrace.length ? cdnTrace : null,
    cdnTraceComplete:
      cdnTrace.length > 0 &&
      complete &&
      ordered.every((record) => (record.selectedSchemaVersion ?? 3) >= 3),
    firstOccurredAt: first.occurredAt,
    lastOccurredAt: last.occurredAt,
    lastReceivedAt: Math.max(...ordered.map((record) => record.receivedAt)),
    startedAt,
    endedAt,
    attempted,
    firstFrame: seenFrame
      ? true
      : complete || (fullSnapshot >= lastGap && fullSnapshot > 0)
        ? false
        : null,
    state,
    bufferStartedAt,
    playingTimeMs,
    contentPlaybackTimeMs: metric("view_content_playback_time"),
    watchTimeMs,
    startupTimeMs: metric("view_time_to_first_frame"),
    rebufferTimeMs,
    rebufferCount: metric("view_rebuffer_count"),
    rebufferRatio:
      watchTimeMs !== null && watchTimeMs > 0 && rebufferTimeMs !== null
        ? Math.min(1, rebufferTimeMs / watchTimeMs)
        : null,
    seekTimeMs: metric("view_seek_duration"),
    seekCount: metric("view_seek_count"),
    hasFatalError: failure(),
    startupFailure: failure("startup"),
    playbackFailure: failure("playback"),
    errors,
    sequence: {
      first: first.event.view_sequence_number,
      last: last.event.view_sequence_number,
      received: ordered.length,
      missing: last.event.view_sequence_number - ordered.length,
      complete,
    },
    quality: {
      bitrateTimeProduct,
      knownPlayingTimeMs,
      weightedBitrateBps:
        knownPlayingTimeMs > 0 ? bitrateTimeProduct / knownPlayingTimeMs : null,
      coverage:
        playingTimeMs !== null && playingTimeMs > 0
          ? Math.min(1, knownPlayingTimeMs / playingTimeMs)
          : null,
    },
    integrity: { counterRegressions: [...regressions].sort() },
  };
}
