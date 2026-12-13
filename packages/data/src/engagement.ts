import { DATA_LIMITS, DataInputError, type DataRecord } from "./types.js";
import { eventIdentity } from "./projection.js";

/** mux-embed's cumulative snapshot, including ordered replayed intervals. */
export function playbackRanges(value: unknown): Array<[number, number]> | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    new TextEncoder().encode(value).byteLength > DATA_LIMITS.playbackRangeBytes
  )
    throw new DataInputError("Invalid content playback ranges.");
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    throw new DataInputError("Invalid content playback ranges.");
  }
  if (!Array.isArray(decoded) || decoded.length > DATA_LIMITS.playbackRanges)
    throw new DataInputError("Invalid content playback ranges.");
  const result: Array<[number, number]> = [];
  for (const range of decoded) {
    if (
      typeof range !== "string" ||
      !/^(?:0|[1-9]\d*)(?:\.\d+)?:(?:0|[1-9]\d*)(?:\.\d+)?$/.test(range)
    )
      throw new DataInputError("Invalid content playback ranges.");
    const [start, end] = range.split(":").map(Number);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start > end ||
      end > DATA_LIMITS.counterMs
    )
      throw new DataInputError("Invalid content playback ranges.");
    const a = Math.round(start),
      b = Math.round(end);
    if (a < b) result.push([a, b]);
  }
  return result;
}

export interface EngagementProjection {
  version: 1;
  videoId: string | null;
  assetId: string | null;
  playbackId: string | null;
  durationMs: number | null;
  ranges: Array<[number, number]> | null;
  snapshotSequence: number | null;
  status: "ready" | "missing" | "ambiguous" | "invalid";
}

/** A snapshot is cumulative: replace by sequence, never add by arrival. */
export function projectEngagement(records: DataRecord[]): EngagementProjection {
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
      record.receivedAt < 0
    )
      throw new DataInputError("Invalid normalized view event.");
    const prior = unique.get(sequence);
    if (prior && eventIdentity(prior.event) !== eventIdentity(event))
      throw new DataInputError("Conflicting view sequence.");
    unique.set(sequence, record);
  }
  const identity = {
    videoId: null as string | null,
    assetId: null as string | null,
    playbackId: null as string | null,
  };
  let durationMs: number | null = null,
    minDuration = Infinity,
    maxDuration = 0,
    ranges: Array<[number, number]> | null = null,
    snapshotSequence: number | null = null,
    ambiguous = false,
    invalid = false;
  for (const { event } of [...unique.values()].sort(
    (a, b) => a.event.view_sequence_number - b.event.view_sequence_number,
  )) {
    for (const [field, key] of [
      ["video_id", "videoId"],
      ["video_asset_id", "assetId"],
      ["video_playback_id", "playbackId"],
    ] as const) {
      const value = event[field];
      if (typeof value === "string" && value) {
        if (identity[key] !== null && identity[key] !== value) ambiguous = true;
        identity[key] ??= value;
      }
    }
    const duration = event.video_source_duration;
    if (
      typeof duration === "number" &&
      Number.isFinite(duration) &&
      duration > 0
    ) {
      durationMs = Math.round(duration);
      minDuration = Math.min(minDuration, durationMs);
      maxDuration = Math.max(maxDuration, durationMs);
    }
    if (Object.hasOwn(event, "video_playback_range")) {
      snapshotSequence = event.view_sequence_number;
      try {
        ranges = playbackRanges(event.video_playback_range);
        invalid = false;
      } catch {
        ranges = null;
        invalid = true;
      }
    }
  }
  if (maxDuration - minDuration > Math.max(250, maxDuration * 0.01))
    ambiguous = true;
  if (
    ranges &&
    durationMs !== null &&
    ranges.some(([, end]) => end > durationMs + 250)
  )
    invalid = true;
  const status: EngagementProjection["status"] = ambiguous
    ? "ambiguous"
    : invalid
      ? "invalid"
      : identity.videoId &&
          durationMs !== null &&
          durationMs >= 10 &&
          ranges !== null
        ? "ready"
        : "missing";
  return {
    version: 1,
    ...identity,
    durationMs,
    ranges:
      status === "ready"
        ? ranges!
            .map(
              ([start, end]) =>
                [start, Math.min(end, durationMs!)] as [number, number],
            )
            .filter(([start, end]) => start < end)
        : null,
    snapshotSequence,
    status,
  };
}
