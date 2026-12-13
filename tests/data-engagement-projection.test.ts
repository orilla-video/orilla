import { describe, it, expect } from "vitest";
import {
  playbackRanges,
  projectEngagement,
} from "../packages/data/src/engagement.js";
import type { DataRecord, MuxEvent } from "../packages/data/src/types.js";

describe("selected content range snapshots", () => {
  it("keeps replayed and overlapping intervals in order and normalizes milliseconds", () => {
    expect(
      playbackRanges(
        '["0:600","10000:10500","0:300","0.4:0.49","300.2:600.8"]',
      ),
    ).toEqual([
      [0, 600],
      [10000, 10500],
      [0, 300],
      [300, 601],
    ]);
  });
  it("distinguishes an unknown snapshot from a known empty snapshot", () => {
    expect(playbackRanges(null)).toBeNull();
    expect(playbackRanges("[]")).toEqual([]);
  });
  it("rejects malformed, nonnumeric, reversed and out-of-range input rather than truncating it", () => {
    for (const input of [
      undefined,
      [],
      {},
      3,
      "",
      "{}",
      "[0]",
      "[[0,1]]",
      "[null]",
      '["0:Infinity"]',
      '["NaN:1"]',
      '["-1:2"]',
      '["2:1"]',
      '["0:86400000.1"]',
      '["0x10:20"]',
      '["1:2:3"]',
    ])
      expect(() => playbackRanges(input)).toThrow();
  });
  it("accepts exact range/end bounds and rejects one additional interval", () => {
    expect(playbackRanges('["0:86400000"]')).toEqual([[0, 86400000]]);
    expect(
      playbackRanges(JSON.stringify(Array(2048).fill("0:1"))),
    ).toHaveLength(2048);
    expect(() =>
      playbackRanges(JSON.stringify(Array(2049).fill("0:1"))),
    ).toThrow();
  });
  it("enforces the byte limit before parsing even when excess is valid JSON whitespace", () => {
    expect(playbackRanges(" ".repeat(65534) + "[]")).toEqual([]);
    expect(() => playbackRanges(" ".repeat(65535) + "[]")).toThrow();
  });
});

const record = (
  sequence: number,
  fields: Partial<MuxEvent> = {},
): DataRecord => ({
  event: {
    event: "heartbeat",
    view_id: "range-view",
    view_sequence_number: sequence,
    viewer_time: sequence * 1000,
    ...fields,
  },
  occurredAt: 100000 + sequence * 1000,
  receivedAt: 120000 + sequence * 1000,
});
const first = () =>
  record(1, {
    event: "viewstart",
    video_id: "video-one",
    video_asset_id: "asset-one",
    video_playback_id: "playback-one",
    video_source_duration: 20000,
    video_playback_range: "[]",
  });

describe("cumulative engagement projection", () => {
  it("replays SDK sequence order and replaces snapshots instead of summing retries", () => {
    const latest = record(3, {
        video_playback_range: '["0:600","10000:10500","0:300"]',
      }),
      older = record(2, { video_playback_range: '["0:600"]' });
    expect(projectEngagement([latest, first(), older, older])).toEqual({
      version: 1,
      videoId: "video-one",
      assetId: "asset-one",
      playbackId: "playback-one",
      durationMs: 20000,
      ranges: [
        [0, 600],
        [10000, 10500],
        [0, 300],
      ],
      snapshotSequence: 3,
      status: "ready",
    });
  });
  it("rejects two different payloads claiming the same sequence", () => {
    expect(() =>
      projectEngagement([
        first(),
        record(2, { video_playback_range: '["0:1"]' }),
        record(2, { video_playback_range: '["0:2"]' }),
      ]),
    ).toThrow();
  });
  it("retains omitted snapshots but explicit null removes known coverage", () => {
    const source = [
      first(),
      record(2, { video_playback_range: '["0:600"]' }),
      record(3),
    ];
    expect(projectEngagement(source)).toMatchObject({
      ranges: [[0, 600]],
      snapshotSequence: 2,
      status: "ready",
    });
    expect(
      projectEngagement([...source, record(4, { video_playback_range: null })]),
    ).toMatchObject({ ranges: null, snapshotSequence: 4, status: "missing" });
  });
  it("a later cumulative snapshot supplies coverage despite missing earlier events", () => {
    expect(
      projectEngagement([
        first(),
        record(8, { video_playback_range: '["0:600","10000:10500"]' }),
      ]),
    ).toMatchObject({
      snapshotSequence: 8,
      status: "ready",
      ranges: [
        [0, 600],
        [10000, 10500],
      ],
    });
  });
  it("distinguishes known zero watching from data that the old decoder discarded", () => {
    expect(projectEngagement([first()])).toMatchObject({
      ranges: [],
      status: "ready",
    });
    const old = first();
    delete old.event.video_playback_range;
    expect(projectEngagement([old])).toMatchObject({
      ranges: null,
      snapshotSequence: null,
      status: "missing",
    });
  });
  it("never combines content or playback identities that changed within one view", () => {
    for (const field of [
      "video_id",
      "video_asset_id",
      "video_playback_id",
    ] as const)
      expect(
        projectEngagement([first(), record(2, { [field]: "another-content" })]),
      ).toMatchObject({ ranges: null, status: "ambiguous" });
  });
  it("accepts small duration differences and clips tiny SDK tail overshoots", () => {
    expect(
      projectEngagement([
        first(),
        record(2, {
          video_source_duration: 20200,
          video_playback_range: '["0:20200"]',
        }),
      ]),
    ).toMatchObject({
      durationMs: 20200,
      status: "ready",
      ranges: [[0, 20200]],
    });
    expect(
      projectEngagement([
        first(),
        record(2, { video_playback_range: '["19000:20100"]' }),
      ]),
    ).toMatchObject({
      durationMs: 20000,
      status: "ready",
      ranges: [[19000, 20000]],
    });
  });
  it("marks mixed duration or large out-of-domain ranges unusable without affecting QoE", () => {
    expect(
      projectEngagement([first(), record(2, { video_source_duration: 22000 })]),
    ).toMatchObject({ status: "ambiguous", ranges: null });
    expect(
      projectEngagement([
        first(),
        record(2, { video_playback_range: '["19000:20251"]' }),
      ]),
    ).toMatchObject({ status: "invalid", ranges: null });
  });
  it("requires a known content ID and usable duration instead of manufacturing an axis", () => {
    expect(
      projectEngagement([record(1, { video_playback_range: "[]" })]),
    ).toMatchObject({ status: "missing", durationMs: null, ranges: null });
    expect(
      projectEngagement([
        record(1, {
          video_id: "short",
          video_source_duration: 9,
          video_playback_range: "[]",
        }),
      ]),
    ).toMatchObject({ status: "missing" });
    expect(
      projectEngagement([
        record(1, {
          video_id: "short",
          video_source_duration: 10,
          video_playback_range: "[]",
        }),
      ]),
    ).toMatchObject({ status: "ready", ranges: [] });
  });
  it("rejects invalid view identities and event counts at the projection boundary", () => {
    expect(() => projectEngagement([])).toThrow();
    expect(() =>
      projectEngagement([
        first(),
        { ...record(2), event: { ...record(2).event, view_id: "other" } },
      ]),
    ).toThrow();
    expect(() => projectEngagement([record(0)])).toThrow();
  });
});
