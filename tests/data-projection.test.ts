import { describe, expect, it } from "vitest";
import fixture from "./fixtures/mux-data-5.18.2.json";
import { decodeMuxPacket } from "../packages/data/src/mux-codec.js";
import { projectView } from "../packages/data/src/projection.js";
import type { DataRecord, MuxEvent } from "../packages/data/src/types.js";
import type { MonitorPoint } from "../packages/data/src/types.js";

function record(
  sequence: number,
  event: string,
  fields: Partial<MuxEvent> = {},
  time = sequence * 100,
): DataRecord {
  return {
    event: {
      view_id: "view",
      view_sequence_number: sequence,
      viewer_time: time,
      event,
      ...fields,
    },
    occurredAt: time + 10_000,
    receivedAt: time + 10_050,
  };
}
const captured = fixture.packets.flatMap((packet) => {
  const { events } = decodeMuxPacket(packet);
  return events.map((event) => ({
    event,
    occurredAt: event.viewer_time + 500,
    receivedAt: packet.metadata.transmission_timestamp + 500,
  }));
});

describe("Data view projection", () => {
  it("reconstructs the captured deltas and retains an error cleared before viewend", () => {
    const view = projectView(captured);
    expect(view).toMatchObject({
      viewId: "acbc5a74-99e4-4a00-aff4-ebad3d37f0f0",
      videoId: "fixture-video",
      attempted: true,
      firstFrame: true,
      state: "ended",
      playingTimeMs: 1103,
      watchTimeMs: 1256,
      startupTimeMs: 152,
      seekCount: 1,
      seekTimeMs: 0,
      rebufferTimeMs: 0,
      startupFailure: false,
      playbackFailure: true,
      hasFatalError: true,
      sequence: {
        first: 1,
        last: 14,
        received: 14,
        missing: 0,
        complete: true,
      },
      quality: { weightedBitrateBps: null, knownPlayingTimeMs: 0, coverage: 0 },
    });
    expect(view.errors).toHaveLength(1);
    expect(view.errors[0]).toMatchObject({
      sequence: 13,
      code: "42",
      message: "Synthetic fatal error",
      phase: "playback",
      operational: true,
    });
    expect(view.startedAt).toBe(1792028439270);
    expect(view.endedAt).toBe(1792028440728);
  });

  it("is deterministic under reversed delivery and identical sequence replays", () => {
    expect(projectView([...captured].reverse())).toEqual(projectView(captured));
    expect(projectView([...captured, ...structuredClone(captured)])).toEqual(
      projectView(captured),
    );
    expect(captured[0].event).not.toHaveProperty("view_time_to_first_frame");
  });

  it("rejects conflicting sequences, mixed views, invalid normalized records and oversized views", () => {
    expect(() => projectView([])).toThrow();
    expect(() =>
      projectView([record(1, "play"), record(1, "pause")]),
    ).toThrow();
    expect(() =>
      projectView([
        record(1, "play"),
        record(2, "pause", { view_id: "other" }),
      ]),
    ).toThrow();
    expect(() =>
      projectView([{ ...record(1, "play"), occurredAt: NaN }]),
    ).toThrow();
    expect(() => projectView([record(10_001, "play")])).toThrow();
    expect(() =>
      projectView(
        Array.from({ length: 10_001 }, (_, i) => record(i + 1, "play")),
      ),
    ).toThrow();
  });

  it("does not turn preload, metadata or a zero counter into a playback attempt", () => {
    const view = projectView([
      record(1, "playerready", {
        view_start: 100,
        view_watch_time: 0,
        view_playing_time_ms_cumulative: 0,
      }),
      record(2, "viewend"),
    ]);
    expect(view.attempted).toBe(false);
    expect(view.firstFrame).toBe(false);
    expect(view.startupTimeMs).toBeNull();
    expect(view.quality.weightedBitrateBps).toBeNull();
    expect(view.rebufferRatio).toBeNull();
  });

  it("does not invent startup time from playing or advanced playhead", () => {
    const view = projectView([
      record(1, "play"),
      record(2, "playing", {
        player_playhead_time: 60_000,
        view_playing_time_ms_cumulative: 500,
      }),
    ]);
    expect(view.attempted).toBe(true);
    expect(view.firstFrame).toBe(true);
    expect(view.startupTimeMs).toBeNull();
    expect(view.playingTimeMs).toBe(500);
    expect(view.watchTimeMs).toBeNull();
  });

  it("preserves actual zero startup and recomputes buffering over watch time", () => {
    const view = projectView([
      record(1, "playing", {
        view_time_to_first_frame: 0,
        view_playing_time_ms_cumulative: 800,
        view_watch_time: 1000,
        view_rebuffer_duration: 200,
        view_rebuffer_count: 1,
      }),
    ]);
    expect(view.startupTimeMs).toBe(0);
    expect(view.rebufferRatio).toBe(0.2);
    expect(view.rebufferCount).toBe(1);
  });

  it("uses wall-clock counters without summing snapshots, pause time, seek jumps or 2x media time", () => {
    const view = projectView([
      record(1, "playing", {
        view_playing_time_ms_cumulative: 0,
        player_playback_rate: 2,
        player_playhead_time: 0,
      }),
      record(2, "pause", {
        view_playing_time_ms_cumulative: 1000,
        view_content_playback_time: 2000,
        player_playhead_time: 2000,
      }),
      record(3, "seeking", {
        view_playing_time_ms_cumulative: 1000,
        player_playhead_time: 90_000,
      }),
      record(4, "seeked", { view_playing_time_ms_cumulative: 1000 }),
      record(5, "playing", {
        view_playing_time_ms_cumulative: 1500,
        view_content_playback_time: 3000,
      }),
    ]);
    expect(view.playingTimeMs).toBe(1500);
    expect(view.contentPlaybackTimeMs).toBe(3000);
  });

  it("weights the previous actual rendition over known playing intervals and exposes missing coverage", () => {
    const view = projectView([
      record(1, "playing", {
        view_playing_time_ms_cumulative: 0,
        video_source_bitrate: 1_000_000,
      }),
      record(2, "renditionchange", {
        view_playing_time_ms_cumulative: 1000,
        video_source_bitrate: 3_000_000,
      }),
      record(3, "pause", { view_playing_time_ms_cumulative: 3000 }),
      record(4, "renditionchange", {
        view_playing_time_ms_cumulative: 3000,
        video_source_bitrate: null,
      }),
      record(5, "viewend", { view_playing_time_ms_cumulative: 4000 }),
    ]);
    expect(view.quality.knownPlayingTimeMs).toBe(3000);
    expect(view.quality.bitrateTimeProduct).toBe(7_000_000_000);
    expect(view.quality.weightedBitrateBps).toBeCloseTo(2_333_333.3333, 3);
    expect(view.quality.coverage).toBe(0.75);
  });

  it("does not assign a rendition to unobserved time across a sequence gap", () => {
    const view = projectView([
      record(1, "playing", {
        view_playing_time_ms_cumulative: 0,
        video_source_bitrate: 1_000_000,
      }),
      record(3, "viewend", {
        view_playing_time_ms_cumulative: 1000,
        video_source_bitrate: 1_000_000,
      }),
    ]);
    expect(view.sequence.missing).toBe(1);
    expect(view.quality.knownPlayingTimeMs).toBe(0);
    expect(view.quality.coverage).toBe(0);
    expect(view.hasFatalError).toBeNull();
    expect(view.startupFailure).toBeNull();
    expect(view.playbackFailure).toBeNull();
  });

  it("distinguishes a startup fatal from a playback fatal and excludes warnings/business errors", () => {
    const startup = projectView([
      record(1, "play"),
      record(2, "error", {
        player_error_code: "NETWORK",
        player_error_severity: "fatal",
      }),
      record(3, "viewend"),
    ]);
    expect(startup).toMatchObject({
      attempted: true,
      firstFrame: false,
      startupFailure: true,
      playbackFailure: false,
      hasFatalError: true,
    });
    expect(startup.errors[0].phase).toBe("startup");
    const nonfatal = projectView([
      record(1, "play"),
      record(2, "error", { player_error_severity: "warning" }),
      record(3, "error", {
        player_error_severity: "fatal",
        player_error_business_exception: true,
      }),
      record(4, "viewend"),
    ]);
    expect(nonfatal).toMatchObject({
      startupFailure: false,
      playbackFailure: false,
      hasFatalError: false,
    });
    expect(nonfatal.errors.map((e) => e.operational)).toEqual([false, false]);
  });

  it("uses the documented default fatal severity and never carries a prior error severity into the next event", () => {
    const view = projectView([
      record(1, "play"),
      record(2, "error", { player_error_severity: "warning" }),
      record(3, "error", { player_error_code: "DEFAULT_FATAL" }),
    ]);
    expect(view.errors.map((e) => e.operational)).toEqual([false, true]);
    expect(view.hasFatalError).toBe(true);
  });

  it("does not classify an error before an unobserved first frame as a proven startup failure", () => {
    const view = projectView([
      record(1, "play"),
      record(3, "error", { player_error_severity: "fatal" }),
    ]);
    expect(view.hasFatalError).toBe(true);
    expect(view.errors[0].phase).toBe("unknown");
    expect(view.firstFrame).toBeNull();
    expect(view.startupFailure).toBeNull();
    expect(view.playbackFailure).toBeNull();
  });

  it("recovers first-frame evidence from a later snapshot without inventing the ordering of a missing error", () => {
    const view = projectView([
      record(1, "play", { view_start: 100 }),
      record(3, "error", { player_error_severity: "fatal" }),
      record(4, "viewend", {
        view_start: 100,
        view_time_to_first_frame: 50,
        view_playing_time_ms_cumulative: 200,
      }),
    ]);
    expect(view.firstFrame).toBe(true);
    expect(view.startupTimeMs).toBe(50);
    expect(view.errors[0].phase).toBe("unknown");
    expect(view.playbackFailure).toBeNull();
    expect(view.startupFailure).toBeNull();
  });

  it("does not regress cumulative counters or count quality twice after a counter reset", () => {
    const view = projectView([
      record(1, "playing", {
        view_playing_time_ms_cumulative: 0,
        video_source_bitrate: 1_000_000,
      }),
      record(2, "heartbeat", {
        view_playing_time_ms_cumulative: 1000,
        view_watch_time: 1100,
      }),
      record(3, "heartbeat", {
        view_playing_time_ms_cumulative: 200,
        view_watch_time: 300,
      }),
      record(4, "viewend", {
        view_playing_time_ms_cumulative: 1000,
        view_watch_time: 1100,
      }),
    ]);
    expect(view.playingTimeMs).toBe(1000);
    expect(view.watchTimeMs).toBe(1100);
    expect(view.quality.knownPlayingTimeMs).toBe(1000);
    expect(view.integrity.counterRegressions).toContain(
      "view_playing_time_ms_cumulative",
    );
  });

  it("keeps absent counters unknown after a missing delta until a full snapshot or value repairs them", () => {
    const partial = [
      record(1, "playing", {
        view_playing_time_ms_cumulative: 0,
        view_watch_time: 100,
      }),
      record(3, "heartbeat", { view_playing_time_ms_cumulative: 1000 }),
    ];
    expect(projectView(partial).watchTimeMs).toBeNull();
    expect(projectView(partial).rebufferTimeMs).toBeNull();
    const repaired = projectView([
      ...partial,
      record(4, "viewend", {
        view_playing_time_ms_cumulative: 1100,
        view_watch_time: 1300,
      }),
    ]);
    expect(repaired.watchTimeMs).toBe(1300);
    expect(repaired.rebufferTimeMs).toBe(0);
    expect(repaired.hasFatalError).toBeNull();
  });

  it("retains explicit unavailable measurements instead of converting them into zero", () => {
    const view = projectView([
      record(1, "viewend", {
        view_watch_time: null,
        view_rebuffer_duration: null,
        video_source_bitrate: null,
      }),
    ]);
    expect(view.watchTimeMs).toBeNull();
    expect(view.rebufferTimeMs).toBeNull();
    expect(view.rebufferRatio).toBeNull();
  });

  it("tracks intent state and continuous buffer start independently from historical errors", () => {
    const records = [
      record(1, "play"),
      record(2, "playing"),
      record(3, "rebufferstart"),
      record(4, "heartbeat"),
    ];
    expect(projectView(records)).toMatchObject({
      state: "buffering",
      bufferStartedAt: 10_300,
    });
    expect(projectView([...records, record(5, "rebufferend")])).toMatchObject({
      state: "playing",
      bufferStartedAt: null,
    });
    expect(
      projectView([...records, record(5, "pause", { player_is_paused: true })])
        .state,
    ).toBe("paused");
    expect(
      projectView([
        ...records,
        record(5, "error", { player_error_severity: "fatal" }),
      ]).state,
    ).toBe("failed");
  });

  it("uses sequence for lifecycle despite a skewed wall clock and preserves latest receipt", () => {
    const view = projectView([
      record(1, "play", {}, 500),
      record(2, "pause", {}, 400),
    ]);
    expect(view.state).toBe("paused");
    expect(view.lastOccurredAt).toBe(10_400);
    expect(view.lastReceivedAt).toBe(10_550);
  });

  it("emits derived monitoring states for every sequence without duplicating the immutable event payload", () => {
    const points: MonitorPoint[] = [];
    projectView(
      [
        record(1, "play", {
          view_start: 100,
          view_playing_time_ms_cumulative: 0,
        }),
        record(2, "playing", {
          view_time_to_first_frame: 100,
          video_source_bitrate: 1_000_000,
        }),
        record(3, "rebufferstart", {
          view_playing_time_ms_cumulative: 100,
          view_watch_time: 200,
        }),
        record(4, "heartbeat", {
          view_watch_time: 300,
          view_rebuffer_duration: 100,
        }),
        record(5, "error", { player_error_severity: "fatal" }),
        record(6, "viewend"),
      ],
      (point) => points.push(point),
    );
    expect(points.map((point) => point.state)).toEqual([
      "startup",
      "playing",
      "buffering",
      "buffering",
      "failed",
      "ended",
    ]);
    expect(points[3]).toMatchObject({
      sequence: 4,
      bufferStartedAt: 10_300,
      firstFrameAt: 10_200,
      startedAt: 10_100,
      watchTimeMs: 300,
      rebufferTimeMs: 100,
      bitrateBps: 1_000_000,
    });
    expect(points[5].lastFailure).toMatchObject({
      occurredAt: 10_500,
      phase: "playback",
    });
    expect(JSON.stringify(points)).not.toMatch(
      /player_error_message|viewer_user_id|video_source_url/,
    );
  });
});
