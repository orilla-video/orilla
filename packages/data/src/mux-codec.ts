import {
  BOOL_FIELDS,
  COUNT_FIELDS,
  DATA_LIMITS,
  DataInputError,
  DIMENSION_FIELDS,
  EXTRA_NUMBER_FIELDS,
  ID_FIELDS,
  TEXT_FIELDS,
  TIME_FIELDS,
  type MuxEvent,
  type MuxPacket,
} from "./types.js";
import { MUX_FIELD_ALIASES } from "./mux-aliases.js";
import { playbackRanges } from "./engagement.js";
import { cdnName } from "./cdn.js";

const ids = new Set<string>(["env_key", "view_id", ...ID_FIELDS]);
const texts = new Set<string>(TEXT_FIELDS);
const times = new Set<string>(TIME_FIELDS);
const counts = new Set<string>(COUNT_FIELDS);
const dimensions = new Set<string>(DIMENSION_FIELDS);
const bools = new Set<string>(BOOL_FIELDS);
const numbers = new Set<string>(EXTRA_NUMBER_FIELDS);
const required = [
  "env_key",
  "view_id",
  "view_sequence_number",
  "viewer_time",
  "event",
];
const selected = [
  ...new Set([
    ...required,
    ...ids,
    ...texts,
    ...times,
    ...counts,
    ...dimensions,
    ...bools,
    ...numbers,
    "player_error_code",
    "video_playback_range",
  ]),
];

function object(value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new DataInputError();
  for (const [key, descriptor] of Object.entries(
    Object.getOwnPropertyDescriptors(value),
  )) {
    if (
      ["__proto__", "prototype", "constructor", "toJSON"].includes(key) ||
      !("value" in descriptor)
    )
      throw new DataInputError();
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new DataInputError();
  return value;
}

/** No URLs or control characters in selected descriptive strings/error messages. */
function safeText(value: string): string {
  return value
    .replace(/https?:\/\/[^\s<>"']+/gi, "[url]")
    .replace(/[^\s<>"']*[?#][^\s<>"']+/g, "[url]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, DATA_LIMITS.scalarString);
}

function field(name: string, value: unknown): string | number | boolean | null {
  if (name === "video_playback_range") {
    const ranges = playbackRanges(value);
    return ranges === null
      ? null
      : JSON.stringify(ranges.map(([start, end]) => `${start}:${end}`));
  }
  if (ids.has(name) || name === "event") {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > DATA_LIMITS.idString ||
      /[\u0000-\u001f\u007f]/.test(value)
    )
      throw new DataInputError();
    if (name === "event" && !/^[a-z][a-z0-9_]{0,63}$/.test(value))
      throw new DataInputError();
    if (
      ["video_asset_id", "video_playback_id"].includes(name) &&
      !/^[a-zA-Z0-9_-]+$/.test(value)
    )
      throw new DataInputError();
    return value;
  }
  if (name === "view_sequence_number")
    return integer(value, 1, DATA_LIMITS.viewEvents);
  if (name === "viewer_time") return integer(value, 0, Number.MAX_SAFE_INTEGER);
  if (value === null) return null;
  if (name === "video_cdn") {
    const name = cdnName(value);
    if (name === null) throw new DataInputError("Invalid CDN label");
    return name;
  }
  if (texts.has(name)) {
    if (typeof value !== "string") throw new DataInputError();
    return safeText(value);
  }
  if (bools.has(name)) {
    if (typeof value !== "boolean") throw new DataInputError();
    return value;
  }
  if (name === "player_error_code") {
    if (typeof value === "string") return safeText(value);
    return integer(value, 0, Number.MAX_SAFE_INTEGER);
  }
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new DataInputError();
  if (value === -1) return null;
  const max = dimensions.has(name)
    ? 32_768
    : name === "video_source_fps"
      ? 1000
      : name === "video_source_bitrate"
        ? 10_000_000_000
        : name === "player_playback_rate"
          ? 100
          : name === "view_start"
            ? Number.MAX_SAFE_INTEGER
            : DATA_LIMITS.counterMs;
  if (
    value < 0 ||
    value > max ||
    ((counts.has(name) || dimensions.has(name) || name === "view_start") &&
      !Number.isSafeInteger(value))
  )
    throw new DataInputError();
  return value;
}

/** Decode selected fields only; unknown client context is never returned for storage. */
export function decodeMuxPacket(value: unknown): MuxPacket {
  const input = object(value);
  // HTTP handlers also enforce their byte limit before parsing; this protects other callers.
  let bytes: number;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(input)).byteLength;
  } catch {
    throw new DataInputError();
  }
  if (bytes > DATA_LIMITS.payloadBytes)
    throw new DataInputError("Analytics batch is too large");
  const metadata = object(input.metadata);
  const transmittedAt = integer(
    metadata.transmission_timestamp,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  if (
    !Array.isArray(input.events) ||
    input.events.length < 1 ||
    input.events.length > DATA_LIMITS.batchEvents
  )
    throw new DataInputError();
  let collectionKey: string | undefined;
  const events = input.events.map((value) => {
    const raw = object(value);
    const output: Record<string, string | number | boolean | null> = {};
    for (const name of selected) {
      const alias = MUX_FIELD_ALIASES[name];
      const longPresent = Object.hasOwn(raw, name);
      const shortPresent = alias !== undefined && Object.hasOwn(raw, alias);
      if (!longPresent && !shortPresent) continue;
      // Check before normalization/truncation: different raw values cannot collapse to one event.
      if (longPresent && shortPresent && raw[name] !== raw[alias])
        throw new DataInputError("Conflicting analytics aliases");
      output[name] = field(name, longPresent ? raw[name] : raw[alias]);
    }
    if (required.some((name) => !Object.hasOwn(output, name)))
      throw new DataInputError("Missing analytics identity");
    const key = output.env_key as string;
    if (collectionKey !== undefined && collectionKey !== key)
      throw new DataInputError("Mixed analytics collection keys");
    collectionKey = key;
    delete output.env_key;
    return output as MuxEvent;
  });
  return { collectionKey: collectionKey!, transmittedAt, events };
}
