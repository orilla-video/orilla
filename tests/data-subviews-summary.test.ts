import { describe, it, expect } from "vitest";
import {
  subviewQuery,
  subviewSelector,
  subviewValue,
  matchesSubviewFilters,
} from "../apps/api/src/modules/analytics/subviews-query.js";
import { SubviewAccumulator } from "../apps/api/src/modules/analytics/subviews-aggregate.js";
import type { SubviewSegment } from "../packages/data/src/subviews.js";

// Hand-calculated intervals catch whole-view dating, double counting, per-bucket
// ranking, sentinel collisions, and filter conjunction instead of same-key OR.
const now = Date.UTC(2026, 9, 15, 4),
  base = Date.UTC(2026, 9, 15);
const query = (
  operation = "breakdown",
  params: Record<string, string | readonly string[]> = {},
  type = "rendition",
) => {
  const url = new URL("http://local/");
  url.searchParams.append("timeframe[]", String(base / 1000));
  url.searchParams.append("timeframe[]", String((base + 7200000) / 1000));
  for (const [k, v] of Object.entries(params))
    for (const item of typeof v === "string" ? [v] : v)
      url.searchParams.append(k, item);
  return subviewQuery(url.href, "tenant", operation, type, now);
};
const segment = (
  start: number,
  end: number,
  playing: number,
  height: number | null = 360,
  extra: Partial<SubviewSegment> = {},
): SubviewSegment => ({
  type: "rendition",
  fromSequence: 1,
  toSequence: 2,
  startedAt: base + start,
  endedAt: base + end,
  playingTimeMs: playing,
  attributes: { video_source_height: height },
  attribution: "observed",
  ...extra,
});
const plain = (rows: any[]) =>
  rows.map((r) => [r.breakdown_value, r.metric_value]);

describe("subview interval aggregation", () => {
  it("clips counter deltas by wall-clock overlap across midnight without using playhead or rate", () => {
    const a = new SubviewAccumulator(
      query("breakdown", { "group_by[]": "video_source_height" }),
    );
    a.add(segment(-1000, 1000, 1000));
    a.add(segment(1000, 3000, 500, 720));
    a.add(segment(7200000, 7201000, 1000, 1080));
    expect(a.totalMs).toBe(1000);
    expect(a.unknownGroupMs).toBe(0);
    expect(plain(a.breakdown().data)).toEqual([
      ["[360]", 500],
      ["[720]", 500],
    ]);
    expect(a.breakdown().data[0].orilla.percentage).toBe(0.5);
  });
  it("preserves fractional counters and separates null, literal sentinel, other, empty, and backslash tuples", () => {
    const a = new SubviewAccumulator(
      query("breakdown", { "group_by[]": "video_source_rendition_name" }),
    );
    for (const [name, ms] of [
      [null, 0.25],
      ["__empty__", 0.5],
      ["other", 1],
      ["", 2],
      ["\\foo", 4],
    ] as const)
      a.add(
        segment(0, 10, ms, 360, {
          attributes: { video_source_rendition_name: name },
        }),
      );
    expect(a.totalMs).toBe(7.75);
    expect(a.unknownGroupMs).toBe(0.25);
    expect(a.breakdown().total_row_count).toBe(5);
    expect(plain(a.ranking(1))).toEqual([
      ['["\\\\foo"]', 4],
      ["other", 3.75],
    ]);
    expect(a.ranking(1)[1].orilla.synthetic_other).toBe(true);
    expect(a.ranking(1)[1].group_by_values).toBeNull();
  });
  it("keeps provided grouping order and absent fields without inferring bitrate or codec from height", () => {
    const a = new SubviewAccumulator(
      query("breakdown", {
        "group_by[]": ["video_source_codec", "video_source_height"],
      }),
    );
    a.add(segment(0, 100, 100, 720));
    expect(a.breakdown().data[0].group_by_values).toEqual([null, 720]);
    expect(a.unknownGroupMs).toBe(100);
  });
  it("keeps N rows plus Other and uses UTF8 ties independent of host locale", () => {
    const a = new SubviewAccumulator(
      query("breakdown", {
        "group_by[]": "video_source_rendition_name",
        limit: "1",
        page: "2",
      }),
    );
    for (const name of ["é", "z", "other"])
      a.add(
        segment(0, 100, 100, 360, {
          attributes: { video_source_rendition_name: name },
        }),
      );
    expect(plain(a.ranking(2))).toEqual([
      ['["other"]', 100],
      ['["z"]', 100],
      ["other", 100],
    ]);
    expect(plain(a.breakdown().data)).toEqual([['["z"]', 100]]);
    expect(a.breakdown().total_row_count).toBe(3);
  });
  it("uses OR for includes of one dimension, AND for different dimensions and every exclusion", () => {
    const q = query("breakdown", {
      "group_by[]": "video_source_height",
      "filters[]": [
        "video_id:a",
        "video_id:b",
        "!video_id:c",
        "video_source_height:360",
        "video_source_height:720",
        "!video_source_height:720",
      ],
    });
    const a = new SubviewAccumulator(q);
    a.add(segment(0, 100, 100), { video_id: "a" });
    a.add(segment(0, 100, 100), { video_id: "b" });
    a.add(segment(0, 100, 100), { video_id: "c" });
    a.add(segment(0, 100, 100, 720), { video_id: "a" });
    a.add(segment(0, 100, 100), { video_id: null });
    expect(a.totalMs).toBe(200);
    expect(q.viewWhere).not.toContain("video_source_height");
    expect(q.values).toContain("a");
    expect(q.values).toContain("b");
  });
  it("negative literal filters retain null unless the missing selector is excluded", () => {
    const f = query("overall", {
      "filters[]": ["!video_source_codec:avc1"],
    }).subviewFilters;
    expect(matchesSubviewFilters(f, () => null)).toBe(true);
    expect(matchesSubviewFilters(f, () => "avc1")).toBe(false);
    expect(
      matchesSubviewFilters(
        query("overall", { "filters[]": ["!video_source_codec:__empty__"] })
          .subviewFilters,
        () => null,
      ),
    ).toBe(false);
  });
  it("returns an empty terminal page with a count before pagination and no invalid zero percentage", () => {
    const a = new SubviewAccumulator(
      query("breakdown", {
        "group_by[]": "video_source_height",
        limit: "1",
        page: "2",
      }),
    );
    a.add(segment(0, 100, 100));
    expect(a.breakdown()).toMatchObject({ data: [], total_row_count: 1 });
    const zero = new SubviewAccumulator(query());
    expect(zero.totalMs).toBe(0);
    expect(zero.breakdown()).toEqual({ data: [], total_row_count: 0 });
    expect(zero.ranking(10)).toEqual([]);
  });
  it("compares requested dimension selectors in request order including an empty group", () => {
    const a = new SubviewAccumulator(
      query("comparison", {
        "group_by[]": "video_source_height",
        dimension: "video_id",
        "values[]": ["b", "missing", "a"],
        breakdown_value_limit: "1",
      }),
    );
    a.add(segment(0, 100, 100), { video_id: "a" });
    a.add(segment(0, 200, 200, 720), { video_id: "a" });
    a.add(segment(0, 100, 50, 1080), { video_id: "b" });
    expect(
      a.comparison().map((g) => [g.dimension_value, plain(g.values)]),
    ).toEqual([
      ["b", [["[1080]", 50]]],
      ["missing", []],
      [
        "a",
        [
          ["[720]", 200],
          ["other", 100],
        ],
      ],
    ]);
    expect(a.comparison()[2].values[0].orilla.percentage).toBeCloseTo(2 / 3);
  });
  it("lists collision-free selectors with display values and literal case-sensitive substring search", () => {
    const a = new SubviewAccumulator(
      query(
        "values",
        { order_by: "value", order_direction: "asc", query: "%_" },
        "playback_mode",
      ),
      "player_playback_mode",
    );
    for (const value of ["x%_", "X%_", "xxx", "__empty__", null])
      a.add(
        segment(0, 100, 10, 360, {
          type: "playback_mode",
          attributes: { player_playback_mode: value },
        }),
      );
    expect(
      a.dimensionValues().data.map((r) => [r.value, r.playing_time]),
    ).toEqual([
      ["X%_", 10],
      ["x%_", 10],
    ]);
    const b = new SubviewAccumulator(
      query(
        "values",
        { order_by: "value", order_direction: "asc" },
        "playback_mode",
      ),
      "player_playback_mode",
    );
    for (const value of [null, "__empty__", "\\foo", ""])
      b.add(
        segment(0, 100, 10, 360, {
          type: "playback_mode",
          attributes: { player_playback_mode: value },
        }),
      );
    expect(
      b
        .dimensionValues()
        .data.map((r) => [
          r.value,
          r.orilla.display_value,
          r.orilla.is_missing,
        ]),
    ).toEqual([
      ["\\", "", false],
      ["\\\\foo", "\\foo", false],
      ["\\__empty__", "__empty__", false],
      ["__empty__", null, true],
    ]);
  });
  it("uses one global TopN across buckets and preserves remaining time as Other in every bucket", () => {
    const q = query("timeseries", {
        "group_by[]": "video_source_height",
        breakdown_value_limit: "1",
      }),
      a = new SubviewAccumulator(q);
    const rows = [
      segment(0, 3600000, 100, 360),
      segment(0, 3600000, 1, 720),
      segment(3600000, 7200000, 200, 720),
    ];
    for (const row of rows) a.add(row);
    a.prepareTimeseries(base + 7200000);
    for (const row of rows) a.addToTimeseries(row);
    expect(plain(a.ranking(1))).toEqual([
      ["[720]", 201],
      ["other", 100],
    ]);
    expect(a.timeseries().map((b) => [b.status, plain(b.values)])).toEqual([
      [
        "complete",
        [
          ["[720]", 1],
          ["other", 100],
        ],
      ],
      [
        "complete",
        [
          ["[720]", 200],
          ["other", 0],
        ],
      ],
    ]);
  });
  it("clips bucket edges, retains a partial bucket, omits later buckets and zero-fills processed empty buckets", () => {
    const q = query("timeseries", { "group_by[]": "video_source_height" }),
      a = new SubviewAccumulator(q),
      s = segment(3599000, 3601000, 1000);
    a.add(s);
    a.prepareTimeseries(base + 3600500);
    a.addToTimeseries(s);
    expect(
      a.timeseries().map((b) => [b.date, b.status, plain(b.values)]),
    ).toEqual([
      ["2026-10-15T00:00:00.000Z", "complete", [["[360]", 500]]],
      ["2026-10-15T01:00:00.000Z", "partial", [["[360]", 500]]],
    ]);
    const empty = new SubviewAccumulator(q);
    empty.prepareTimeseries(base + 3600000);
    expect(empty.timeseries()).toEqual([
      { date: "2026-10-15T00:00:00.000Z", status: "complete", values: [] },
    ]);
    const pending = new SubviewAccumulator(q);
    pending.prepareTimeseries(base);
    expect(pending.timeseries()).toEqual([]);
  });
  it("clips a non-boundary query start while preserving the UTC bucket identity", () => {
    const q = query("timeseries", { "group_by[]": "video_source_height" });
    q.timeframe = [base / 1000 + 1800, base / 1000 + 5400];
    const a = new SubviewAccumulator(q),
      s = segment(0, 7200000, 2000);
    a.add(s);
    a.prepareTimeseries(base + 5400000);
    a.addToTimeseries(s);
    expect(a.totalMs).toBe(1000);
    expect(
      a.timeseries().map((b) => [b.date, b.values[0].metric_value]),
    ).toEqual([
      ["2026-10-15T00:00:00.000Z", 500],
      ["2026-10-15T01:00:00.000Z", 500],
    ]);
  });
  it("fails the whole aggregation instead of truncating more than 10000 groups", () => {
    const a = new SubviewAccumulator(
      query("breakdown", { "group_by[]": "video_source_height" }),
    );
    for (let i = 1; i <= 10000; i++) a.add(segment(0, 1, 1, i));
    expect(() => a.add(segment(0, 1, 1, 10001))).toThrow(
      expect.objectContaining({ statusCode: 413 }),
    );
  });
  it("retains both clipped UTC edges of a rolling thirty-day window and conserves fractional time", () => {
    const at = Date.UTC(2026, 9, 15, 4, 30),
      q = subviewQuery(
        "/?timeframe[]=30:days",
        "tenant",
        "timeseries",
        "rendition",
        at,
      ),
      a = new SubviewAccumulator(q);
    const s = segment(0, 1, 1, 360, {
      startedAt: q.timeframe[0] * 1000,
      endedAt: q.timeframe[1] * 1000,
    });
    a.add(s);
    a.prepareTimeseries(at);
    a.addToTimeseries(s);
    const rows = a.timeseries();
    expect(rows).toHaveLength(721);
    expect(rows[0].date).toBe("2026-09-15T04:00:00.000Z");
    expect(rows.at(-1)?.date).toBe("2026-10-15T04:00:00.000Z");
    expect(
      rows.reduce((sum, b) => sum + b.values[0].metric_value, 0),
    ).toBeCloseTo(1, 12);
  });
  it("uses clipped UTC days and fills processed empty days under the same global grouping", () => {
    const q = subviewQuery(
        "/?timeframe[]=2:days&time_granularity=day&group_by[]=video_source_height",
        "tenant",
        "timeseries",
        "rendition",
        base,
      ),
      a = new SubviewAccumulator(q);
    const s = segment(0, 1, 100, 720, {
      startedAt: base - 1000,
      endedAt: base + 1000,
    });
    a.add(s);
    a.prepareTimeseries(base);
    a.addToTimeseries(s);
    expect(a.totalMs).toBe(50);
    expect(
      a.timeseries().map((b) => [b.date, b.status, b.values[0].metric_value]),
    ).toEqual([
      ["2026-10-13T00:00:00.000Z", "complete", 0],
      ["2026-10-14T00:00:00.000Z", "complete", 50],
    ]);
  });
});

describe("subview query contract", () => {
  it("round-trips missing and literal sentinel, empty, backslash, Unicode and percent values", () => {
    for (const [value, selector] of [
      [null, "__empty__"],
      ["__empty__", "\\__empty__"],
      ["", "\\"],
      ["\\foo", "\\\\foo"],
      ["á:%_", "á:%_"],
    ] as const) {
      expect(subviewSelector(value)).toBe(selector);
      expect(subviewValue(selector)).toBe(value);
    }
  });
  it("has a bounded default period and type-specific grouping and value pagination", () => {
    const q = subviewQuery("/", "tenant", "overall", "playback_mode", now);
    expect(q.timeframe).toEqual([1791950400, 1792036800]);
    expect(q.groupBy).toEqual(["player_playback_mode"]);
    expect(query("values", { limit: "250", page: "1000000" })).toMatchObject({
      limit: 250,
      offset: 249999750,
    });
    expect(
      query("breakdown", {
        "group_by[]": ["video_source_height", "video_source_fps"],
      }),
    ).toMatchObject({ groupBy: ["video_source_height", "video_source_fps"] });
  });
  it.each([
    ["overall", { limit: "1" }, "rendition"],
    ["breakdown", { "group_by[]": "player_playback_mode" }, "rendition"],
    [
      "breakdown",
      { "group_by[]": ["video_source_height", "video_source_height"] },
      "rendition",
    ],
    ["breakdown", { "group_by[]": "video_source_height" }, "playback_mode"],
    ["breakdown", { limit: "101" }, "rendition"],
    ["values", { limit: "251" }, "rendition"],
    ["values", { page: "1000001" }, "rendition"],
    ["values", { query: "a".repeat(513) }, "rendition"],
    ["overall", { "filters[]": "country:US" }, "rendition"],
    ["overall", { "filters[]": "player_playback_mode:pip" }, "rendition"],
    ["overall", { "filters[]": Array(21).fill("video_id:a") }, "rendition"],
    ["comparison", { dimension: "video_id", "values[]": [] }, "rendition"],
    [
      "comparison",
      { dimension: "video_id", "values[]": ["a", "b", "c", "d", "e"] },
      "rendition",
    ],
    [
      "comparison",
      { dimension: "video_id", "values[]": ["a", "a"] },
      "rendition",
    ],
    ["timeseries", { time_granularity: "minute" }, "rendition"],
    ["timeseries", { breakdown_value_limit: "101" }, "rendition"],
    ["overall", {}, "invented"],
  ] as const)(
    "rejects unsupported or excessive %s options %j (%s)",
    (op, p, t) =>
      expect(() => query(op, p, t)).toThrow(
        expect.objectContaining({ statusCode: 400 }),
      ),
  );
  it("rejects duplicate scalars and timeframe spans greater than thirty days even with a future end", () => {
    expect(() => query("values", { limit: ["1", "2"] })).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
    const params = new URLSearchParams();
    params.append("timeframe[]", String(now / 1000 - 2592000));
    params.append("timeframe[]", String(now / 1000 + 60));
    expect(() =>
      subviewQuery("/?" + params, "tenant", "overall", "rendition", now),
    ).toThrow(expect.objectContaining({ statusCode: 400 }));
  });
});
