import { describe, it, expect } from "vitest";
import { projectSubviews } from "../packages/data/src/subviews.js";
import type { DataRecord, MuxEvent } from "../packages/data/src/types.js";
const a = {
  video_source_width: 640,
  video_source_height: 360,
  video_source_bitrate: 500000,
  video_source_fps: 24,
  video_source_codec: "avc1.low",
  video_source_rendition_name: "360p",
};
const b = {
  video_source_width: 1280,
  video_source_height: 720,
  video_source_bitrate: 1500000,
  video_source_fps: 29.97,
  video_source_codec: "avc1.high",
  video_source_rendition_name: "720p",
};
function r(
  sequence: number,
  at: number,
  counter: number | null | undefined,
  fields: Partial<MuxEvent> = {},
): DataRecord {
  return {
    event: {
      view_id: "subview-one",
      view_sequence_number: sequence,
      viewer_time: at,
      event: "heartbeat",
      ...(counter === undefined
        ? {}
        : { view_playing_time_ms_cumulative: counter }),
      ...fields,
    },
    occurredAt: at,
    receivedAt: at + 100,
  };
}
const first = () =>
  r(1, 1000, 0, {
    event: "viewstart",
    video_id: "content",
    video_asset_id: "asset",
    video_playback_id: "playback",
    ...a,
    player_playback_mode: "standard",
  });
const select = (
  p: ReturnType<typeof projectSubviews>,
  type: "rendition" | "playback_mode",
) => p.segments.filter((s) => s.type === type);

describe("counter-derived subview intervals", () => {
  it("charges quality and mode changes to the preceding state while preserving measured wall-clock sums", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, 100, { event: "renditionchange", ...b }),
      r(3, 1200, 200, {
        event: "playbackmodechange",
        player_playback_mode: "fullscreen",
      }),
      r(4, 1250, 250, { event: "pause" }),
      r(5, 1500, 250, {
        event: "playbackmodechange",
        player_playback_mode: "pip",
      }),
      r(6, 1550, 300, {
        event: "pause",
        player_playhead_time: 10000,
        player_playback_rate: 2,
      }),
    ]);
    expect(result).toMatchObject({
      version: 1,
      status: "ready",
      playingTimeMs: 300,
      placedPlayingTimeMs: 300,
      unplacedPlayingTimeMs: 0,
      unknownMetadataMs: { rendition: 0, playback_mode: 0 },
      sequenceGaps: 0,
    });
    expect(
      select(result, "rendition").map((s) => [
        s.playingTimeMs,
        s.attributes.video_source_height,
      ]),
    ).toEqual([
      [100, 360],
      [100, 720],
      [50, 720],
      [50, 720],
    ]);
    expect(
      select(result, "playback_mode").map((s) => [
        s.playingTimeMs,
        s.attributes.player_playback_mode,
      ]),
    ).toEqual([
      [100, "standard"],
      [100, "standard"],
      [50, "fullscreen"],
      [50, "pip"],
    ]);
    expect(
      select(result, "rendition").map((s) => [s.startedAt, s.endedAt]),
    ).toEqual([
      [1000, 1100],
      [1100, 1200],
      [1200, 1250],
      [1500, 1550],
    ]);
  });
  it("uses one view clock anchor so packet delivery jitter does not discard valid intervals", () => {
    const source = [
      { ...first(), occurredAt: 1050, receivedAt: 1150 },
      { ...r(2, 1100, 100), occurredAt: 1110, receivedAt: 1210 },
      { ...r(3, 1200, 200), occurredAt: 1230, receivedAt: 1330 },
    ];
    const result = projectSubviews(source);
    expect(result).toMatchObject({
      playingTimeMs: 200,
      placedPlayingTimeMs: 200,
      unplacedPlayingTimeMs: 0,
      firstOccurredAt: 1010,
      lastOccurredAt: 1210,
    });
    expect(
      select(result, "rendition").map((s) => [s.startedAt, s.endedAt]),
    ).toEqual([
      [1010, 1110],
      [1110, 1210],
    ]);
  });
  it("replays sequence order once and chooses the earliest identical received record", () => {
    const middle = r(2, 1100, 100),
      late = { ...middle, occurredAt: 1150, receivedAt: 1600 },
      end = r(3, 1200, 200);
    expect(projectSubviews([end, late, first(), middle])).toEqual(
      projectSubviews([first(), middle, end]),
    );
  });
  it("never credits playhead jumps, paused elapsed time or playback rate without a counter increase", () => {
    const result = projectSubviews([
      first(),
      r(2, 100000, 0, {
        event: "seeking",
        player_playhead_time: 80000,
        player_playback_rate: 3,
      }),
      r(3, 200000, 0, { event: "pause" }),
    ]);
    expect(result).toMatchObject({
      status: "ready",
      playingTimeMs: 0,
      placedPlayingTimeMs: 0,
      unplacedPlayingTimeMs: 0,
      segments: [],
    });
  });
  it("distinguishes missing counters from a known zero", () => {
    expect(projectSubviews([r(1, 1000, undefined)])).toMatchObject({
      status: "missing",
      playingTimeMs: null,
      placedPlayingTimeMs: null,
      unplacedPlayingTimeMs: null,
      unknownMetadataMs: null,
      segments: [],
    });
    expect(projectSubviews([r(1, 1000, 0)])).toMatchObject({
      status: "ready",
      playingTimeMs: 0,
      placedPlayingTimeMs: 0,
      unplacedPlayingTimeMs: 0,
      segments: [],
    });
  });
  it("keeps an initial positive counter unplaced instead of inventing its interval", () => {
    const result = projectSubviews([
      r(1, 1000, 100, { ...a, player_playback_mode: "standard" }),
      r(2, 1100, 150),
    ]);
    expect(result).toMatchObject({
      playingTimeMs: 150,
      placedPlayingTimeMs: 50,
      unplacedPlayingTimeMs: 100,
    });
    expect(select(result, "rendition")[0]).toMatchObject({
      startedAt: 1050,
      endedAt: 1100,
      playingTimeMs: 50,
    });
  });
  it("retains omitted metadata but boundary snapshots clear absent attributes", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, 100),
      r(3, 1200, 200, {
        event: "renditionchange",
        video_source_height: 1080,
        video_source_fps: null,
      }),
      r(4, 1300, 300),
    ]);
    expect(select(result, "rendition")[1].attributes).toEqual(a);
    expect(select(result, "rendition")[2].attributes).toEqual({
      video_source_width: null,
      video_source_height: 1080,
      video_source_bitrate: null,
      video_source_fps: null,
      video_source_codec: null,
      video_source_rendition_name: null,
    });
  });
  it("does not reuse a mode when its boundary omitted the actual mode payload", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, 100, { event: "playbackmodechange" }),
      r(3, 1200, 200),
    ]);
    expect(
      select(result, "playback_mode")[0].attributes.player_playback_mode,
    ).toBe("standard");
    expect(select(result, "playback_mode")[1]).toMatchObject({
      attributes: { player_playback_mode: null },
      attribution: "missing_metadata",
    });
    expect(result.unknownMetadataMs?.playback_mode).toBe(100);
  });
  it("marks an unsignalled metadata change unknown for only that type before accepting the new state", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, 100, { video_source_height: 720 }),
      r(3, 1200, 200),
    ]);
    expect(select(result, "rendition")[0]).toMatchObject({
      attribution: "unsignalled_change",
    });
    expect(
      Object.values(select(result, "rendition")[0].attributes).every(
        (v) => v === null,
      ),
    ).toBe(true);
    expect(select(result, "rendition")[1].attributes.video_source_height).toBe(
      720,
    );
    expect(result.unknownMetadataMs).toEqual({
      rendition: 100,
      playback_mode: 0,
    });
  });
  it("retains a numeric baseline through an omitted counter if no state boundary intervenes", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, undefined),
      r(3, 1200, 200),
    ]);
    expect(result).toMatchObject({
      placedPlayingTimeMs: 200,
      unplacedPlayingTimeMs: 0,
      unknownMetadataMs: { rendition: 0, playback_mode: 0 },
    });
  });
  it("does not divide a delta across a state change that omitted its boundary counter", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, undefined, { event: "renditionchange", ...b }),
      r(3, 1200, 200),
      r(4, 1250, 250),
    ]);
    expect(select(result, "rendition")[0].attribution).toBe(
      "missing_boundary_counter",
    );
    expect(select(result, "rendition")[1].attributes.video_source_height).toBe(
      720,
    );
    expect(result.unknownMetadataMs).toEqual({
      rendition: 200,
      playback_mode: 0,
    });
  });
  it("treats explicit null counter as lost timing until a new numeric baseline", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, null),
      r(3, 1200, 200),
      r(4, 1250, 250),
    ]);
    expect(result).toMatchObject({
      playingTimeMs: 250,
      placedPlayingTimeMs: 50,
      unplacedPlayingTimeMs: 200,
    });
  });
  it("loses attribution across a gap then recomposes after the late packet arrives", () => {
    const third = r(3, 1200, 200, { event: "renditionchange", ...b }),
      fourth = r(4, 1300, 300),
      missing = r(2, 1100, 100);
    const partial = projectSubviews([first(), third, fourth]);
    expect(partial.sequenceGaps).toBe(1);
    expect(select(partial, "rendition")[0].attribution).toBe("sequence_gap");
    expect(select(partial, "rendition")[1].attributes.video_source_height).toBe(
      720,
    );
    expect(partial.unknownMetadataMs).toEqual({
      rendition: 200,
      playback_mode: 300,
    });
    const corrected = projectSubviews([fourth, third, first(), missing]);
    expect(corrected.sequenceGaps).toBe(0);
    expect(corrected.unknownMetadataMs).toEqual({
      rendition: 0,
      playback_mode: 0,
    });
    expect(
      select(corrected, "rendition").map(
        (s) => s.attributes.video_source_height,
      ),
    ).toEqual([360, 360, 720]);
  });
  it("keeps explicit unknown labels literal and normalizes only physically absent values", () => {
    const result = projectSubviews([
      r(1, 1000, 0, {
        video_source_height: 0,
        video_source_width: 0,
        video_source_bitrate: 0,
        video_source_fps: 0,
        video_source_codec: "unknown",
        video_source_rendition_name: "__empty__",
        player_playback_mode: "custom_mode",
      }),
      r(2, 1100, 100),
    ]);
    expect(select(result, "rendition")[0].attributes).toEqual({
      video_source_width: null,
      video_source_height: null,
      video_source_bitrate: null,
      video_source_fps: null,
      video_source_codec: "unknown",
      video_source_rendition_name: "__empty__",
    });
    expect(
      select(result, "playback_mode")[0].attributes.player_playback_mode,
    ).toBe("custom_mode");
  });
  it("keeps known time with entirely absent metadata as missing attributes", () => {
    const result = projectSubviews([r(1, 1000, 0), r(2, 1100, 100)]);
    expect(result.unknownMetadataMs).toEqual({
      rendition: 100,
      playback_mode: 100,
    });
    expect(result.placedPlayingTimeMs).toBe(100);
    expect(
      result.segments.every((s) => s.attribution === "missing_metadata"),
    ).toBe(true);
  });
  it("keeps fractional counters without accumulating rounding error", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, 99.5),
      r(3, 1200, 200.25),
    ]);
    expect(result).toMatchObject({
      playingTimeMs: 200.25,
      placedPlayingTimeMs: 200.25,
      unplacedPlayingTimeMs: 0,
    });
    expect(select(result, "rendition").map((s) => s.playingTimeMs)).toEqual([
      99.5, 100.75,
    ]);
  });
  it("keeps impossible timing unplaced and recovers on a later measured baseline", () => {
    const result = projectSubviews([first(), r(2, 1010, 100), r(3, 1020, 110)]);
    expect(result).toMatchObject({
      playingTimeMs: 110,
      placedPlayingTimeMs: 10,
      unplacedPlayingTimeMs: 100,
    });
  });
  it("allows only two milliseconds of endpoint quantization", () => {
    const tolerated = projectSubviews([first(), r(2, 1099, 100)]);
    expect(tolerated).toMatchObject({
      placedPlayingTimeMs: 100,
      unplacedPlayingTimeMs: 0,
    });
    expect(select(tolerated, "rendition")[0]).toMatchObject({
      startedAt: 1000,
      endedAt: 1099,
    });
    expect(projectSubviews([first(), r(2, 1097, 100)])).toMatchObject({
      placedPlayingTimeMs: 0,
      unplacedPlayingTimeMs: 100,
    });
  });
  it("does not overlap a placed interval after a backward or duplicate clock reading", () => {
    const result = projectSubviews([
      first(),
      r(2, 1100, 100),
      r(3, 1090, 150),
      r(4, 1090, 160),
      r(5, 1200, 200),
    ]);
    expect(result).toMatchObject({
      playingTimeMs: 200,
      placedPlayingTimeMs: 140,
      unplacedPlayingTimeMs: 60,
    });
    const values = select(result, "rendition");
    expect(values).toHaveLength(2);
    expect(values[1].startedAt).toBeGreaterThanOrEqual(values[0].endedAt);
  });
  it("refuses counter resets without presenting old or new cycles as a complete distribution", () => {
    expect(
      projectSubviews([
        first(),
        r(2, 1100, 100),
        r(3, 1200, 10),
        r(4, 1300, 200),
      ]),
    ).toMatchObject({
      status: "ambiguous",
      playingTimeMs: null,
      placedPlayingTimeMs: null,
      unplacedPlayingTimeMs: null,
      segments: [],
    });
  });
  it.each(["video_id", "video_asset_id", "video_playback_id"] as const)(
    "refuses mixed %s identity within one view",
    (field) => {
      expect(
        projectSubviews([first(), r(2, 1100, 100, { [field]: "other" })]),
      ).toMatchObject({
        status: "ambiguous",
        playingTimeMs: null,
        segments: [],
      });
    },
  );
  it("rejects conflicting sequences, mixed views and invalid bounds at the normalized interface", () => {
    expect(() => projectSubviews([])).toThrow();
    expect(() => projectSubviews([first(), r(1, 1000, 100)])).toThrow();
    expect(() =>
      projectSubviews([first(), r(2, 1100, 100, { view_id: "other" })]),
    ).toThrow();
    expect(() => projectSubviews([r(0, 1000, 0)])).toThrow();
    expect(() => projectSubviews([r(10001, 1000, 0)])).toThrow();
    expect(() => projectSubviews([r(1, -1, 0)])).toThrow();
    expect(() => projectSubviews([r(1, 1000, -1)])).toThrow();
    expect(() => projectSubviews([r(1, 1000, 86400001)])).toThrow();
  });
});
