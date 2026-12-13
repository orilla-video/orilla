import { describe, it, expect } from "vitest";
import {
  EngagementAccumulator,
  engagementHotspots,
} from "../packages/data/src/engagement-summary.js";
import type { EngagementProjection } from "../packages/data/src/engagement.js";
const view = (
  ranges: Array<[number, number]>,
  durationMs = 10000,
): EngagementProjection => ({
  version: 1,
  videoId: "video",
  assetId: null,
  playbackId: null,
  durationMs,
  ranges,
  snapshotSequence: 4,
  status: "ready",
});

describe("owned watched-range aggregation", () => {
  it("counts replays in intensity, unions them for reach, and includes known-empty views", () => {
    const summary = new EngagementAccumulator(10000);
    summary.add(
      view([
        [0, 2000],
        [8000, 10000],
        [0, 1000],
      ]),
    );
    summary.add(view([]));
    expect(summary.summary()).toEqual({
      eligibleViews: 2,
      heatmap: [1, 0.5, 0, 0, 0, 0, 0, 0, 0.5, 0.5],
      retention: [0.5, 0.5, 0, 0, 0, 0, 0, 0, 0.5, 0.5],
    });
  });
  it("does not create a zero curve for missing coverage or count excluded views", () => {
    const summary = new EngagementAccumulator(10000);
    summary.add({ ...view([]), status: "missing", ranges: null });
    expect(summary.summary()).toEqual({
      eligibleViews: 0,
      heatmap: [],
      retention: [],
    });
    summary.add(view([[1000, 2000]]));
    expect(summary.summary()).toMatchObject({
      eligibleViews: 1,
      heatmap: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
    });
  });
  it("preserves fractional reach and the exact width of an unequal last bucket", () => {
    const summary = new EngagementAccumulator(1001);
    summary.add(
      view(
        [
          [0, 50],
          [900, 1000],
        ],
        1001,
      ),
    );
    const result = summary.summary();
    expect(result.heatmap[0]).toBe(0.5);
    expect(result.heatmap[9]).toBeCloseTo(100 / 101, 12);
    expect(result.retention).toEqual(result.heatmap);
  });
  it("merges nested/adjacent intervals only for reach without mutating stored snapshots", () => {
    const ranges: Array<[number, number]> = [
        [2000, 4000],
        [0, 3000],
        [1000, 2000],
        [4000, 5000],
      ],
      original = JSON.stringify(ranges),
      summary = new EngagementAccumulator(10000);
    summary.add(view(ranges));
    expect(summary.summary()).toMatchObject({
      heatmap: [1, 2, 2, 1, 1, 0, 0, 0, 0, 0],
      retention: [1, 1, 1, 1, 1, 0, 0, 0, 0, 0],
    });
    expect(JSON.stringify(ranges)).toBe(original);
  });
  it("uses valid nonempty buckets at both duration limits and rejects a mismatched timeline", () => {
    const tiny = new EngagementAccumulator(10);
    tiny.add(view([[0, 10]], 10));
    expect(tiny.summary().heatmap).toEqual(Array(10).fill(1));
    const long = new EngagementAccumulator(86400000);
    long.add(view([[0, 86400000]], 86400000));
    expect(long.summary().heatmap).toEqual(Array(1000).fill(1));
    expect(() => new EngagementAccumulator(9)).toThrow();
    expect(() => new EngagementAccumulator(NaN)).toThrow();
    expect(() => new EngagementAccumulator(10.5)).toThrow();
    expect(() =>
      new EngagementAccumulator(10000).add(view([[0, 10000]], 20000)),
    ).toThrow();
  });
  it("repeated reads neither mutate sums nor change later additions", () => {
    const summary = new EngagementAccumulator(10000);
    summary.add(view([[0, 10000]]));
    expect(summary.summary()).toEqual(summary.summary());
    summary.add(view([[0, 10000]]));
    expect(summary.summary()).toMatchObject({
      eligibleViews: 2,
      heatmap: Array(10).fill(1),
      retention: Array(10).fill(1),
    });
  });
});

describe("owned hot and cold plateaus", () => {
  const heatmap = [2, 2, 1, 0, 0, 0, 0, 0, 0, 1];
  it("detects high plateaus and edge peaks with exclusive content times", () => {
    expect(engagementHotspots(heatmap, 10000, 5, "desc")).toEqual([
      { start_ms: 0, end_ms: 2000, score: 1 },
      { start_ms: 9000, end_ms: 10000, score: 0.5 },
    ]);
  });
  it("detects valleys for ascending order instead of reversing peak results", () => {
    expect(engagementHotspots(heatmap, 10000, 5, "asc")).toEqual([
      { start_ms: 3000, end_ms: 9000, score: 0 },
    ]);
  });
  it("does not infer moments from low volume or a flat curve", () => {
    expect(engagementHotspots(heatmap, 10000, 4, "desc")).toEqual([]);
    expect(engagementHotspots(Array(10).fill(1), 10000, 50, "desc")).toEqual(
      [],
    );
    expect(engagementHotspots([], 10000, 0, "asc")).toEqual([]);
  });
  it("orders equal peaks chronologically and suppresses low-contrast fluctuations", () => {
    expect(
      engagementHotspots([0, 1, 0, 0, 1, 0, 0, 0.05, 0, 0], 10000, 5, "desc"),
    ).toEqual([
      { start_ms: 1000, end_ms: 2000, score: 1 },
      { start_ms: 4000, end_ms: 5000, score: 1 },
    ]);
  });
  it("keeps the last exclusive boundary for a non-divisible timeline", () => {
    expect(
      engagementHotspots([0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 1001, 5, "desc"),
    ).toEqual([{ start_ms: 900, end_ms: 1001, score: 1 }]);
  });
});
