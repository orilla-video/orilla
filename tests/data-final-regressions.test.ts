import { it, expect } from "vitest";
import fixture from "./fixtures/mux-data-5.18.2.json";
import { decodeMuxPacket } from "../packages/data/src/mux-codec.js";
import { projectView } from "../packages/data/src/projection.js";
import type { DataRecord, MuxEvent } from "../packages/data/src/types.js";

it("the actual SDK paused-seek deltas remain paused immediately after seeked", () => {
  const events = fixture.packets.flatMap(
    (packet) => decodeMuxPacket(packet).events,
  );
  const end = events.findIndex((event) => event.event === "seeked");
  expect(end).toBeGreaterThan(0);
  const records = events.slice(0, end + 1).map((event) => ({
    event,
    occurredAt: event.viewer_time,
    receivedAt: event.viewer_time,
  }));
  expect(records.at(-1)!.event).not.toHaveProperty("player_is_paused");
  expect(projectView(records).state).toBe("paused");
});

it("credential-bearing relative and scheme-relative references are sanitized before becoming selected error text", () => {
  for (const reference of [
    "/stream/video.m3u8?token=relative-private#fragment-private",
    "//media.example/video?token=relative-private#fragment-private",
    "../video.m3u8?token=relative-private",
    "video.m3u8?token=relative-private",
    "stream?token=relative-private",
    "?token=relative-private",
    "#fragment-private",
  ]) {
    const packet = decodeMuxPacket({
      metadata: { transmission_timestamp: 10000 },
      events: [
        {
          env_key: "fixture-key",
          view_id: "view",
          view_sequence_number: 1,
          viewer_time: 10000,
          event: "error",
          player_error_message: "GET " + reference + " failed",
        },
      ],
    });
    expect(JSON.stringify(packet.events)).not.toMatch(
      /relative-private|fragment-private|token=/,
    );
  }
});

it("a later frame after paused startup cannot rewrite an already observed startup failure into playback failure", () => {
  const record = (
    sequence: number,
    event: string,
    time: number,
    fields: Partial<MuxEvent> = {},
  ): DataRecord => ({
    event: {
      view_id: "startup-recovery",
      view_sequence_number: sequence,
      viewer_time: time,
      event,
      ...fields,
    },
    occurredAt: time,
    receivedAt: 12000,
  });
  const view = projectView([
    record(1, "play", 0, { view_start: 0, player_is_paused: false }),
    record(2, "pause", 1000, { player_is_paused: true }),
    record(3, "error", 8000, {
      player_error_code: 42,
      player_error_severity: "fatal",
    }),
    record(4, "play", 10000, { player_is_paused: false }),
    record(5, "playing", 11000, {
      view_time_to_first_frame: 2000,
      view_playing_time_ms_cumulative: 0,
    }),
    record(6, "viewend", 12000, {
      view_time_to_first_frame: 2000,
      view_playing_time_ms_cumulative: 1000,
    }),
  ]);
  expect(view.errors[0].phase).toBe("startup");
  expect(view.startupFailure).toBe(true);
  expect(view.playbackFailure).toBe(false);
});
