import { createHash } from "node:crypto";
import type { TextField, ViewError, ViewProjection } from "./types.js";

export interface ExportViewRow {
  id: string;
  tenantId: string;
  projection: ViewProjection;
}
export type ExportCell = string | number | boolean | null;
type Context = {
  row: ExportViewRow;
  p: ViewProjection;
  error: ViewError | undefined;
};
type Column = {
  name: string;
  unit: string;
  read: (context: Context) => ExportCell;
};
const column = (name: string, unit: string, read: Column["read"]): Column => ({
  name,
  unit,
  read,
});

function timestamp(time: number | null): string | null {
  if (time === null) return null;
  if (!Number.isSafeInteger(time) || time < 0 || time > 253402300799999)
    throw new Error("Invalid export timestamp");
  return new Date(time).toISOString().slice(0, -1).replace("T", " ");
}
const textColumns: ReadonlyArray<readonly [string, TextField]> = [
  ["video_title", "video_title"],
  ["video_series", "video_series"],
  ["stream_type", "video_stream_type"],
  ["player_instance_id", "player_instance_id"],
  ["player_name", "player_name"],
  ["player_version", "player_version"],
  ["player_software", "player_software_name"],
  ["player_software_version", "player_software_version"],
  ["mux_embed", "mux_embed"],
  ["mux_embed_version", "mux_embed_version"],
  ["viewer_device_category", "viewer_device_category"],
  ["viewer_device_name", "viewer_device_name"],
  ["operating_system", "viewer_os_family"],
  ["operating_system_version", "viewer_os_version"],
  ["browser", "viewer_browser_name"],
  ["browser_version", "viewer_browser_version"],
  ["viewer_connection_type", "viewer_connection_type"],
  ["view_session_id", "session_id"],
];
// Explicit registry: neither payload keys nor future projection fields become new CSV columns.
const columns: readonly Column[] = [
  ...textColumns.map(([name, field]) =>
    column(name, "text", ({ p }) => p.attributes[field] ?? null),
  ),
  column("environment_id", "opaque_id", ({ row }) => row.tenantId),
  column("view_id", "opaque_id", ({ row }) => row.id),
  column("sdk_view_id", "opaque_id", ({ p }) => p.viewId),
  column("orilla_view_revision", "sha256", () => null),
  column("viewer_user_id", "environment_hash", ({ p }) => p.viewerId),
  column("video_id", "opaque_id", ({ p }) => p.videoId),
  column("view_start", "utc_ms", ({ p }) => timestamp(p.startedAt)),
  column("view_end", "utc_ms", ({ p }) =>
    timestamp(p.endedAt ?? p.lastOccurredAt),
  ),
  column("view_first_event", "utc_ms", ({ p }) => timestamp(p.firstOccurredAt)),
  column("view_last_event", "utc_ms", ({ p }) => timestamp(p.lastOccurredAt)),
  column("view_last_received", "utc_ms", ({ p }) =>
    timestamp(p.lastReceivedAt),
  ),
  column("view_playing_time", "ms", ({ p }) => p.playingTimeMs),
  column(
    "view_content_playback_time",
    "ms",
    ({ p }) => p.contentPlaybackTimeMs,
  ),
  column("watch_time", "ms", ({ p }) => p.watchTimeMs),
  column("video_startup_time", "ms", ({ p }) => p.startupTimeMs),
  column("rebuffer_duration", "ms", ({ p }) => p.rebufferTimeMs),
  column("rebuffer_count", "events", ({ p }) => p.rebufferCount),
  column("rebuffer_percentage", "fraction", ({ p }) => p.rebufferRatio),
  column("rebuffer_frequency", "events_per_ms", ({ p }) =>
    p.rebufferCount === null || p.watchTimeMs === null || p.watchTimeMs <= 0
      ? null
      : p.rebufferCount / p.watchTimeMs,
  ),
  column("view_seek_duration", "ms", ({ p }) => p.seekTimeMs),
  column("view_seek_count", "events", ({ p }) => p.seekCount),
  column(
    "weighted_average_bitrate",
    "bps",
    ({ p }) => p.quality.weightedBitrateBps,
  ),
  column(
    "weighted_average_bitrate_coverage",
    "fraction",
    ({ p }) => p.quality.coverage,
  ),
  column(
    "known_bitrate_playing_time",
    "ms",
    ({ p }) => p.quality.knownPlayingTimeMs,
  ),
  column("has_fatal_error", "boolean", ({ p }) => p.hasFatalError),
  column("video_startup_failure", "boolean", ({ p }) => p.startupFailure),
  column("playback_failure", "boolean", ({ p }) => p.playbackFailure),
  column("view_first_frame", "boolean", ({ p }) => p.firstFrame),
  column("view_sequence_complete", "boolean", ({ p }) => p.sequence.complete),
  column("view_missing_events", "events", ({ p }) => p.sequence.missing),
  column("view_event_count", "events", ({ p }) => p.sequence.received),
  column("player_error_code", "text", ({ error }) => error?.code ?? null),
  column("player_error_message", "text", ({ error }) => error?.message ?? null),
  column(
    "player_error_severity",
    "text",
    ({ error }) => error?.severity ?? null,
  ),
  column(
    "player_error_business_exception",
    "boolean",
    ({ error }) => error?.businessException ?? null,
  ),
  column(
    "player_error_operational",
    "boolean",
    ({ error }) => error?.operational ?? null,
  ),
  column("player_error_phase", "text", ({ error }) => error?.phase ?? null),
].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

export const DATA_VIEW_CSV_SCHEMA = Object.freeze({
  id: "orilla.data.views.v1",
  version: 1,
  columns: Object.freeze(
    columns.map(({ name, unit }) => Object.freeze({ name, unit })),
  ),
});

/** Input is a normalized stored projection; raw identities/events are never exported. */
export function dataViewExportRecord(
  row: ExportViewRow,
): Readonly<Record<string, ExportCell>> {
  const p = row.projection,
    error = p.errors.find((error) => error.operational === true) ?? p.errors[0];
  const entries = columns.map(({ name, read }): [string, ExportCell] => {
    const value = read({ row, p, error });
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("Non-finite export metric");
    if (
      value !== null &&
      !["string", "number", "boolean"].includes(typeof value)
    )
      throw new Error("Invalid export cell");
    return [name, value];
  });
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        DATA_VIEW_CSV_SCHEMA.id,
        entries.filter(([name]) => name !== "orilla_view_revision"),
      ]),
    )
    .digest("hex");
  return Object.fromEntries(
    entries.map(([name, value]) => [
      name,
      name === "orilla_view_revision" ? revision : value,
    ]),
  );
}

function encodeCell(value: ExportCell): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "t" : "f";
  if (typeof value === "number") return String(value);
  const safe =
    /^\s*[=+\-@]/u.test(value) || /^[\t\r\n]/u.test(value)
      ? "'" + value
      : value;
  return /[",\r\n]/u.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}
export function dataViewCsvHeader(): string {
  return columns.map(({ name }) => name).join(",") + "\n";
}
export function dataViewCsvRow(row: ExportViewRow): string {
  const record = dataViewExportRecord(row);
  return columns.map(({ name }) => encodeCell(record[name])).join(",") + "\n";
}
/** Lazy rows let the worker bound memory and propagate downstream cancellation. */
export async function* dataViewCsv(
  rows: AsyncIterable<ExportViewRow>,
): AsyncGenerator<string> {
  yield dataViewCsvHeader();
  for await (const row of rows) yield dataViewCsvRow(row);
}

export function utcExportWindow(date: string): { start: Date; end: Date } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000"))
    throw new Error("Invalid export date");
  const start = new Date(date + "T00:00:00.000Z");
  if (
    !Number.isFinite(start.getTime()) ||
    start.toISOString().slice(0, 10) !== date
  )
    throw new Error("Invalid export date");
  return { start, end: new Date(start.getTime() + 86_400_000) };
}
export function viewExportDate(p: ViewProjection): string {
  return timestamp(p.endedAt ?? p.lastOccurredAt)!.slice(0, 10);
}
