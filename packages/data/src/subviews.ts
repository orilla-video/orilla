import {
  DATA_LIMITS,
  DataInputError,
  type DataRecord,
  type MuxEvent,
} from "./types.js";
import { eventIdentity } from "./projection.js";

export const RENDITION_DIMENSIONS = [
  "video_source_bitrate",
  "video_source_width",
  "video_source_height",
  "video_source_fps",
  "video_source_codec",
  "video_source_rendition_name",
] as const;
export type SubviewType = "rendition" | "playback_mode";
export type SubviewDimension =
  | (typeof RENDITION_DIMENSIONS)[number]
  | "player_playback_mode";
export type SubviewAttributes = Partial<
  Record<SubviewDimension, string | number | null>
>;
export type SubviewAttribution =
  | "observed"
  | "sequence_gap"
  | "missing_boundary_counter"
  | "unsignalled_change"
  | "missing_metadata";
export interface SubviewSegment {
  type: SubviewType;
  fromSequence: number;
  toSequence: number;
  startedAt: number;
  endedAt: number;
  playingTimeMs: number;
  attributes: SubviewAttributes;
  attribution: SubviewAttribution;
}
export interface SubviewProjection {
  version: 1;
  status: "ready" | "missing" | "ambiguous";
  firstOccurredAt: number;
  lastOccurredAt: number;
  playingTimeMs: number | null;
  placedPlayingTimeMs: number | null;
  unplacedPlayingTimeMs: number | null;
  unknownMetadataMs: Record<SubviewType, number> | null;
  sequenceGaps: number;
  segments: SubviewSegment[];
}
const types: SubviewType[] = ["rendition", "playback_mode"];
const dimensions: Record<SubviewType, readonly SubviewDimension[]> = {
  rendition: RENDITION_DIMENSIONS,
  playback_mode: ["player_playback_mode"],
};
function empty(type: SubviewType): SubviewAttributes {
  return Object.fromEntries(dimensions[type].map((key) => [key, null]));
}
function attribute(
  event: MuxEvent,
  key: SubviewDimension,
): string | number | null {
  const value = event[key];
  if (value === null || value === "" || value === 0) return null;
  if (
    key === "video_source_codec" ||
    key === "video_source_rendition_name" ||
    key === "player_playback_mode"
  ) {
    if (typeof value !== "string" || value.length > DATA_LIMITS.scalarString)
      throw new DataInputError("Invalid normalized subview attribute.");
  } else {
    const max =
      key === "video_source_fps"
        ? 1000
        : key === "video_source_bitrate"
          ? 10_000_000_000
          : 32_768;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > max ||
      ((key === "video_source_width" || key === "video_source_height") &&
        !Number.isSafeInteger(value))
    )
      throw new DataInputError("Invalid normalized subview attribute.");
  }
  return value as string | number;
}

/** Positive cumulative deltas belong to the state BEFORE a boundary event. */
export function projectSubviews(records: DataRecord[]): SubviewProjection {
  if (!records.length || records.length > DATA_LIMITS.viewEvents)
    throw new DataInputError("Invalid view event count.");
  const viewId = records[0].event.view_id,
    unique = new Map<number, DataRecord>();
  for (const record of records) {
    const event = record.event,
      sequence = event.view_sequence_number;
    if (
      !viewId ||
      event.view_id !== viewId ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      sequence > DATA_LIMITS.viewEvents ||
      !Number.isSafeInteger(record.occurredAt) ||
      record.occurredAt < 0 ||
      !Number.isSafeInteger(record.receivedAt) ||
      record.receivedAt < 0 ||
      !Number.isSafeInteger(event.viewer_time) ||
      event.viewer_time < 0
    )
      throw new DataInputError("Invalid normalized view event.");
    const prior = unique.get(sequence);
    if (prior && eventIdentity(prior.event) !== eventIdentity(event))
      throw new DataInputError("Conflicting view sequence.");
    if (
      !prior ||
      record.receivedAt < prior.receivedAt ||
      (record.receivedAt === prior.receivedAt &&
        record.occurredAt < prior.occurredAt)
    )
      unique.set(sequence, record);
  }
  const ordered = [...unique.values()].sort(
    (a, b) => a.event.view_sequence_number - b.event.view_sequence_number,
  );
  // One anchor removes per-packet delivery jitter. Minimum offset represents
  // the shortest observed delivery; late data can refine the whole projection.
  const offset = Math.min(
    ...ordered.map((r) => r.occurredAt - r.event.viewer_time),
  );
  const mapped = ordered.map((r) => r.event.viewer_time + offset),
    validClock = mapped.every((at) => Number.isSafeInteger(at) && at >= 0);
  const bounds = validClock ? mapped : ordered.map((r) => r.occurredAt);
  const firstOccurredAt = Math.min(...bounds),
    lastOccurredAt = Math.max(...bounds);
  const states: Record<SubviewType, SubviewAttributes> = {
    rendition: empty("rendition"),
    playback_mode: empty("playback_mode"),
  };
  const dirty: Record<SubviewType, boolean> = {
    rendition: false,
    playback_mode: false,
  };
  const unknown: Record<SubviewType, number> = {
    rendition: 0,
    playback_mode: 0,
  };
  const identities = new Map<string, string>(),
    segments: SubviewSegment[] = [];
  let lastSequence = 0,
    sequenceGaps = 0,
    gapSinceCounter = false,
    ambiguous = !validClock;
  let counter: number | null = null,
    counterAt: number | null = null,
    counterSequence = 0,
    lastPlacedEnd = 0,
    unplaced = 0;
  for (const { event } of ordered) {
    const occurredAt = event.viewer_time + offset;
    const sequence = event.view_sequence_number,
      gap = sequence - lastSequence - 1;
    if (gap > 0) {
      sequenceGaps += gap;
      gapSinceCounter = true;
    }
    for (const field of [
      "video_id",
      "video_asset_id",
      "video_playback_id",
    ] as const) {
      const value = event[field];
      if (typeof value === "string" && value) {
        const previous = identities.get(field);
        if (previous !== undefined && previous !== value) ambiguous = true;
        identities.set(field, value);
      }
    }
    const before = {
      rendition: states.rendition,
      playback_mode: states.playback_mode,
    };
    const changed: Record<SubviewType, boolean> = {
      rendition: false,
      playback_mode: false,
    };
    const boundary: Record<SubviewType, boolean> = {
      rendition: event.event === "renditionchange",
      playback_mode: event.event === "playbackmodechange",
    };
    const snapshot = event.event === "viewstart" || event.event === "viewend";
    for (const type of types) {
      const next =
        gap > 0 || snapshot || boundary[type]
          ? empty(type)
          : { ...states[type] };
      for (const key of dimensions[type])
        if (Object.hasOwn(event, key)) next[key] = attribute(event, key);
      changed[type] = dimensions[type].some(
        (key) => before[type][key] !== next[key],
      );
      states[type] = next;
    }
    const present = Object.hasOwn(event, "view_playing_time_ms_cumulative"),
      value = event.view_playing_time_ms_cumulative;
    if (
      present &&
      value !== null &&
      (typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > DATA_LIMITS.counterMs)
    )
      throw new DataInputError("Invalid normalized playing counter.");
    if (typeof value === "number") {
      if (counter !== null && value < counter) ambiguous = true;
      const delta = counter === null ? value : value - counter;
      if (delta > 0) {
        const start =
          counterAt === null
            ? NaN
            : Math.max(counterAt, occurredAt - delta, lastPlacedEnd);
        if (
          counter === null ||
          counterAt === null ||
          !Number.isFinite(start) ||
          occurredAt <= start ||
          delta > occurredAt - start + 2
        ) {
          unplaced += delta;
        } else {
          for (const type of types) {
            const attribution: SubviewAttribution = gapSinceCounter
              ? "sequence_gap"
              : dirty[type]
                ? "missing_boundary_counter"
                : changed[type] && !boundary[type]
                  ? "unsignalled_change"
                  : Object.values(before[type]).some((v) => v !== null)
                    ? "observed"
                    : "missing_metadata";
            segments.push({
              type,
              fromSequence: counterSequence,
              toSequence: sequence,
              startedAt: start,
              endedAt: occurredAt,
              playingTimeMs: delta,
              attributes:
                attribution === "observed" ? { ...before[type] } : empty(type),
              attribution,
            });
            if (attribution !== "observed") unknown[type] += delta;
          }
          lastPlacedEnd = occurredAt;
        }
      }
      counter = value;
      counterAt = occurredAt;
      counterSequence = sequence;
      gapSinceCounter = false;
      dirty.rendition = false;
      dirty.playback_mode = false;
    } else {
      if (present && value === null) counterAt = null;
      for (const type of types) if (changed[type]) dirty[type] = true;
    }
    lastSequence = sequence;
  }
  if (segments.length > DATA_LIMITS.subviewSegments)
    throw new DataInputError(
      "Subview projection exceeds its bounded interval budget.",
    );
  const status = ambiguous
    ? "ambiguous"
    : counter === null
      ? "missing"
      : "ready";
  return {
    version: 1,
    status,
    firstOccurredAt,
    lastOccurredAt,
    playingTimeMs: status === "ready" ? counter : null,
    placedPlayingTimeMs:
      status === "ready" ? Math.max(0, counter! - unplaced) : null,
    unplacedPlayingTimeMs:
      status === "ready" ? Math.min(counter!, unplaced) : null,
    unknownMetadataMs: status === "ready" ? unknown : null,
    sequenceGaps,
    segments: status === "ready" ? segments : [],
  };
}
