import { it, expect } from "vitest";
import { projectView } from "../packages/data/src/projection.js";
import type { MuxEvent, ViewProjection } from "../packages/data/src/types.js";
import {
  dataViewCsv,
  dataViewCsvHeader,
  dataViewCsvRow,
  dataViewExportRecord,
  utcExportWindow,
  viewExportDate,
  type ExportViewRow,
} from "../packages/data/src/view-export-csv.js";

import { parseCsv } from "./helpers/parse-csv.js";

function fixture(events?: MuxEvent[]): ExportViewRow {
  const start = Date.parse("2026-10-14T23:59:59.700Z");
  const e = (
    sequence: number,
    event: string,
    elapsed: number,
    fields: Partial<MuxEvent> = {},
  ): MuxEvent => ({
    view_id: "sdk-original-view",
    view_sequence_number: sequence,
    viewer_time: start + elapsed,
    event,
    ...fields,
  });
  const defaults = [
    e(1, "play", 0, {
      view_start: start,
      video_id: "video-a",
      video_title: 'Clase, "audio"\nEspañol',
      viewer_user_id: "opaque-environment-viewer",
      video_series: "Curso",
      player_name: "Orilla",
      viewer_browser_name: "Firefox",
    }),
    e(2, "playing", 200, {
      view_time_to_first_frame: 200,
      video_source_bitrate: 400000,
    }),
    e(3, "error", 250, {
      player_error_code: 98,
      player_error_message: "Aviso",
      player_error_severity: "warning",
    }),
    e(4, "error", 1200, {
      player_error_code: 42,
      player_error_message: 'Fallo, "final"\nOtra línea',
    }),
    e(5, "viewend", 1500, {
      view_watch_time: 1500,
      view_playing_time_ms_cumulative: 1000,
      view_rebuffer_duration: 0,
      view_rebuffer_count: 0,
      view_seek_duration: 0,
      view_seek_count: 0,
    }),
  ];
  return {
    id: "server-view",
    tenantId: "environment-a",
    projection: projectView(
      (events ?? defaults).map((event) => ({
        event,
        occurredAt: event.viewer_time,
        receivedAt: event.viewer_time + 5,
      })),
    ),
  };
}
function decoded(row: ExportViewRow) {
  const [headers, cells] = parseCsv(dataViewCsvHeader() + dataViewCsvRow(row));
  expect(cells).toHaveLength(headers.length);
  return Object.fromEntries(headers.map((name, i) => [name, cells[i]]));
}

it("exports real projected identity, counters, UTC instants and the operational error after an earlier warning", () => {
  const result = decoded(fixture());
  expect(result).toMatchObject({
    environment_id: "environment-a",
    view_id: "server-view",
    sdk_view_id: "sdk-original-view",
    viewer_user_id: "opaque-environment-viewer",
    video_id: "video-a",
    video_title: 'Clase, "audio"\nEspañol',
    video_series: "Curso",
    browser: "Firefox",
    player_name: "Orilla",
    view_start: "2026-10-14 23:59:59.700",
    view_end: "2026-10-15 00:00:01.200",
    view_playing_time: "1000",
    watch_time: "1500",
    video_startup_time: "200",
    rebuffer_duration: "0",
    rebuffer_count: "0",
    rebuffer_percentage: "0",
    rebuffer_frequency: "0",
    view_seek_count: "0",
    view_seek_duration: "0",
    player_error_code: "42",
    player_error_message: 'Fallo, "final"\nOtra línea',
    player_error_phase: "playback",
    playback_failure: "t",
    video_startup_failure: "f",
    has_fatal_error: "t",
    view_sequence_complete: "t",
    view_missing_events: "0",
  });
  expect(result.orilla_view_revision).toMatch(/^[a-f0-9]{64}$/);
});

it("keeps numeric zero, boolean false and unavailable values distinct in the exported cells", () => {
  const row = fixture([
    {
      view_id: "zero-view",
      view_sequence_number: 1,
      viewer_time: 1000,
      event: "viewend",
      view_playing_time_ms_cumulative: 0,
      view_watch_time: 0,
    },
  ]);
  expect(decoded(row)).toMatchObject({
    view_playing_time: "0",
    watch_time: "0",
    has_fatal_error: "f",
    playback_failure: "f",
    video_startup_failure: "f",
    video_startup_time: "",
    weighted_average_bitrate: "",
    weighted_average_bitrate_coverage: "",
    viewer_user_id: "",
    player_error_code: "",
    view_sequence_complete: "t",
  });
});

it("does not turn incomplete failure information into zero or a successful startup", () => {
  const row = fixture([
    {
      view_id: "gapped",
      view_sequence_number: 2,
      viewer_time: 2000,
      event: "error",
      player_error_code: 42,
    },
  ]);
  expect(decoded(row)).toMatchObject({
    playback_failure: "",
    video_startup_failure: "",
    view_sequence_complete: "f",
    view_missing_events: "1",
    player_error_phase: "unknown",
  });
});

it("uses raw millisecond denominators for frequency and preserves per-view fractions", () => {
  const row = fixture([
    {
      view_id: "ratios",
      view_sequence_number: 1,
      viewer_time: 1000,
      event: "play",
    },
    {
      view_id: "ratios",
      view_sequence_number: 2,
      viewer_time: 3000,
      event: "viewend",
      view_watch_time: 2000,
      view_playing_time_ms_cumulative: 1800,
      view_rebuffer_duration: 200,
      view_rebuffer_count: 2,
    },
  ]);
  expect(decoded(row)).toMatchObject({
    rebuffer_frequency: "0.001",
    rebuffer_percentage: "0.1",
    rebuffer_duration: "200",
    rebuffer_count: "2",
  });
});

it("round-trips commas, quotes, Unicode and multiline text as one CSV record", () => {
  const row = fixture();
  row.projection.attributes.video_title = 'Diálogo 👋, "uno"\r\ndos';
  const bytes = dataViewCsvHeader() + dataViewCsvRow(row);
  expect(bytes).toContain('"Diálogo 👋, ""uno""\r\ndos"');
  expect(parseCsv(bytes)).toHaveLength(2);
  expect(decoded(row).video_title).toBe('Diálogo 👋, "uno"\r\ndos');
});

it("makes formula-like text inert under the owned CSV policy while leaving ordinary text intact", () => {
  for (const [title, want] of [
    ["=SUM(1,2)", "'=SUM(1,2)"],
    [" +42", "' +42"],
    ["-42", "'-42"],
    ["@evil", "'@evil"],
    ["\tvalue", "'\tvalue"],
    ["\nvalue", "'\nvalue"],
    ["\rvalue", "'\rvalue"],
    ["Title = ok", "Title = ok"],
    ["'already", "'already"],
  ]) {
    const row = fixture();
    row.projection.attributes.video_title = title;
    expect(decoded(row).video_title).toBe(want);
  }
});

it("allowlists exported fields and never substitutes a raw attribute for the environment-hashed identity", () => {
  const row = fixture();
  row.projection.attributes = {
    ...row.projection.attributes,
    viewer_user_id: "raw-private-viewer",
    api_key: "private-api-value",
    page_url: "https://example.invalid/?token=private-token",
  } as ViewProjection["attributes"];
  const output = dataViewCsvHeader() + dataViewCsvRow(row);
  expect(output).not.toMatch(
    /raw-private-viewer|private-api-value|private-token/,
  );
  expect(decoded(row).viewer_user_id).toBe("opaque-environment-viewer");
});

it("gives a stable row revision across property order while identifying a real corrected metric", () => {
  const row = fixture(),
    original = dataViewExportRecord(row).orilla_view_revision;
  row.projection.attributes = Object.fromEntries(
    Object.entries(row.projection.attributes).reverse(),
  );
  expect(dataViewExportRecord(row).orilla_view_revision).toBe(original);
  row.projection.playingTimeMs = 1001;
  expect(dataViewExportRecord(row).orilla_view_revision).not.toBe(original);
  const another = { ...row, tenantId: "environment-b" };
  expect(dataViewExportRecord(another).orilla_view_revision).not.toBe(
    dataViewExportRecord(row).orilla_view_revision,
  );
});

it("partitions cross-midnight views by UTC end and uses the last event when an end event is absent", () => {
  const row = fixture();
  expect(viewExportDate(row.projection)).toBe("2026-10-15");
  row.projection.endedAt = null;
  row.projection.lastOccurredAt = Date.parse("2026-10-16T00:00:00Z");
  expect(viewExportDate(row.projection)).toBe("2026-10-16");
  const { start, end } = utcExportWindow("2024-02-29");
  expect(start.toISOString()).toBe("2024-02-29T00:00:00.000Z");
  expect(end.toISOString()).toBe("2024-03-01T00:00:00.000Z");
});

it("rejects rolled-over dates, path-shaped dates, timezone suffixes and non-finite metric cells", () => {
  for (const date of [
    "2026-02-29",
    "2024-02-30",
    "2026-13-01",
    "26-10-14",
    "2026-10-14Z",
    "../2026-10-14",
    "2026-10-14T00:00:00Z",
  ])
    expect(() => utcExportWindow(date)).toThrow();
  const row = fixture();
  row.projection.playingTimeMs = Infinity;
  expect(() => dataViewCsvRow(row)).toThrow();
});

it("emits a header before consuming rows and preserves async iterator cleanup on early cancellation", async () => {
  let consumed = 0,
    closed = false;
  async function* rows() {
    try {
      consumed++;
      yield fixture();
      consumed++;
      yield fixture();
    } finally {
      closed = true;
    }
  }
  const stream = dataViewCsv(rows());
  const header = await stream.next();
  expect(consumed).toBe(0);
  expect(parseCsv(header.value!)[0]).toContain("view_id");
  const first = await stream.next();
  expect(consumed).toBe(1);
  expect(first.done).toBe(false);
  await stream.return(undefined);
  expect(consumed).toBe(1);
  expect(closed).toBe(true);
});

it("provides a usable header-only export for an empty day", async () => {
  async function* empty() {}
  let result = "";
  for await (const chunk of dataViewCsv(empty())) result += chunk;
  const rows = parseCsv(result);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toContain("view_id");
  expect(rows[0]).toContain("orilla_view_revision");
});
